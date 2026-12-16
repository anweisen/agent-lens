package net.anweisen.agentlens.audio;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.blaze3d.audio.Library;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.IntBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;
import net.anweisen.agentlens.capture.Capture;
import net.anweisen.agentlens.capture.Images;
import net.anweisen.agentlens.core.Lens;
import net.anweisen.agentlens.game.ClientThread;
import net.anweisen.agentlens.game.Ticks;
import net.anweisen.agentlens.http.ApiException;
import net.anweisen.agentlens.http.Json;
import net.anweisen.agentlens.util.Rect;
import net.anweisen.agentlens.util.Reflect;
import net.minecraft.client.Minecraft;
import net.minecraft.client.resources.sounds.SoundInstance;
import net.minecraft.client.sounds.SoundEngine;
import net.minecraft.client.sounds.SoundManager;
import net.minecraft.sounds.SoundSource;
import org.lwjgl.openal.ALC10;
import org.lwjgl.openal.SOFTDeviceClock;
import org.lwjgl.openal.SOFTReopenDevice;

/**
 * Records what the game mixes. The launcher starts the client on OpenAL Soft's wave writer, whose output file is a
 * symlink to /dev/null. A recording points the link at a real file and reopens the device (which starts a new
 * file); stopping points it back. Positions in the recording come from the device's sample clock, so a sound the
 * game starts is placed to within one mixer period (about 5 ms), however long the API calls around it take.
 */
public final class Recorder {

  public static final long DEFAULT_MAX_MS = 120_000;
  public static final long LIMIT_MS = 600_000;
  private static final String FRAME_PATTERN = "frame-%05d.jpg";
  private static final Path NOWHERE = Path.of("/dev/null");
  // grabbed frames waiting for the JPEG writer: about 3.7 MB each at 720p
  private static final int QUEUE = 12;

  // slot: the frame's place on the tick grid (interval ticks from the start); files are named by it until finish
  private record Pending(Capture.Frame frame, Rect rect, long ms, long slot) {
  }

  private static final Pending DONE = new Pending(null, null, 0, -1);
  // a grab takes about three rendered frames (about 52 ms at 60 fps): every tick needs two grabs in flight
  private static final int GRABBERS_AT_EVERY_TICK = 2;

  private static final class Session {
    Path out;
    Path wavOut;
    Path raw;
    boolean audio;
    long device;
    int rate;
    long clock0;
    long tick0;
    long frame0;
    long maxMs;
    int maxFrames;
    final List<JsonObject> sounds = new ArrayList<>();
    final List<Analysis.Marker> markers = new ArrayList<>();
    JsonElement region;
    int pad;
    int intervalTicks;
    Path framesDir;
    volatile Rect rect;
    // written frames as {slot, ms}
    final List<long[]> written = new ArrayList<>();
    volatile String frameError;
    Thread worker;
    final List<Thread> helpers = new ArrayList<>();
    int grabbers = 1;
    Thread writer;
    final BlockingQueue<Pending> pending = new ArrayBlockingQueue<>(QUEUE);
    int grabbed;
    int queuePeak;
    long queueWaitMs;
    long grabMs;
    long grabMsMax;
    volatile boolean stop;

    synchronized boolean full() {
      return grabbed >= maxFrames;
    }

    synchronized void count(long grabMillis, long waitMillis, int queued) {
      grabbed++;
      grabMs += grabMillis;
      grabMsMax = Math.max(grabMsMax, grabMillis);
      queueWaitMs += waitMillis;
      queuePeak = Math.max(queuePeak, queued);
    }

    double ms() {
      return audio
        ? (SOFTDeviceClock.alcGetInteger64vSOFT(device, SOFTDeviceClock.ALC_DEVICE_CLOCK_SOFT) - clock0) / 1e6
        : (System.nanoTime() - clock0) / 1e6;
    }
  }

  private static volatile Session session;
  // a recording that reached its maxMs: kept for the next stop
  private static JsonObject finished;
  private static boolean listening;

  private Recorder() {
  }

  private static Path link() {
    String file = System.getProperty("agentlens.audioFile");
    if (file == null || file.isBlank()) {
      throw ApiException.conflict("this client was started without the recording audio backend "
        + "(-Dagentlens.audioFile, ALSOFT_DRIVERS=wave): restart it with the current launcher");
    }
    return Path.of(file);
  }

  private static void point(Path link, Path target) throws IOException {
    Path tmp = link.resolveSibling(link.getFileName() + ".new");
    Files.deleteIfExists(tmp);
    Files.createSymbolicLink(tmp, target);
    Files.move(tmp, link, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
  }

  private static boolean reopen(long device) {
    return SOFTReopenDevice.alcReopenDeviceSOFT(device, (ByteBuffer) null, (IntBuffer) null);
  }

  /** Client thread. */
  private static long device(Minecraft minecraft) {
    SoundManager manager = minecraft.getSoundManager();
    SoundEngine engine = Reflect.get(SoundManager.class, manager, "soundEngine");
    if (!Reflect.<Boolean>get(SoundEngine.class, engine, "loaded")) {
      throw ApiException.conflict("the sound engine is not loaded");
    }
    Library library = Reflect.get(SoundEngine.class, engine, "library");
    String name = String.valueOf(library.currentDeviceName());
    if (!name.contains("Wave File Writer")) {
      throw ApiException.conflict("the sound device is \"" + name + "\", not OpenAL Soft's wave writer: the client "
        + "must run with ALSOFT_DRIVERS=wave (the launcher default)");
    }
    if (minecraft.options.getSoundSourceVolume(SoundSource.MASTER) <= 0) {
      throw ApiException.conflict("the master volume is 0, nothing would be recorded");
    }
    if (!listening) {
      manager.addListener((instance, events, range) -> heard(instance));
      listening = true;
    }
    return Reflect.<Long>get(Library.class, library, "currentDevice");
  }

  /** Client thread: the game starts a sound. */
  private static void heard(SoundInstance instance) {
    Session current = session;
    if (current == null || !current.audio) return;
    try {
      // started silently (music with its category at 0): nothing to hear, nothing to mark
      if (Minecraft.getInstance().options.getFinalSoundSourceVolume(instance.getSource()) <= 0) return;
      double ms = current.ms();
      JsonObject json = new JsonObject();
      json.addProperty("ms", Math.round(ms));
      json.addProperty("tick", Ticks.client() - current.tick0);
      json.addProperty("id", instance.getIdentifier().toString());
      if (instance.getSound() != null) json.addProperty("file", instance.getSound().getLocation().toString());
      json.addProperty("source", instance.getSource().getName());
      json.addProperty("volume", Math.round(instance.getVolume() * 1000) / 1000.0);
      json.addProperty("pitch", Math.round(instance.getPitch() * 1000) / 1000.0);
      if (instance.isRelative()) json.addProperty("relative", true);
      else json.add("pos", Json.array(instance.getX(), instance.getY(), instance.getZ()));
      synchronized (current.sounds) {
        current.sounds.add(json);
        float pitch = instance.getPitch();
        String label = instance.getIdentifier().getPath();
        current.markers.add(new Analysis.Marker(ms, pitch == 1 ? label : label + " x" + json.get("pitch")));
      }
    } catch (RuntimeException error) {
      Lens.LOG.warn("cannot describe a sound", error);
    }
  }

  public static synchronized JsonObject start(Path out, boolean audio, JsonElement video, int intervalTicks, int pad,
    long maxMs) {
    if (session != null) throw ApiException.conflict("a recording is running: " + session.out + " (record stop)");
    finished = null;
    Session next = new Session();
    next.out = out;
    next.audio = audio;
    next.maxMs = maxMs;
    String name = out.getFileName().toString();
    String stem = name.replaceFirst("\\.[^.]+$", "");
    if (audio) {
      Path link = link();
      next.wavOut = name.toLowerCase(java.util.Locale.ROOT).endsWith(".wav") ? out : out.resolveSibling(stem + ".wav");
      next.raw = link.resolveSibling(link.getFileName() + ".rec");
      next.device = ClientThread.call(() -> device(Minecraft.getInstance()));
      next.rate = ALC10.alcGetInteger(next.device, ALC10.ALC_FREQUENCY);
      try {
        point(link, next.raw);
        if (!reopen(next.device)) throw new IOException("OpenAL refused to reopen the device");
      } catch (IOException error) {
        silence(link, next.device);
        throw new ApiException(500, "cannot start recording: " + error.getMessage());
      }
      next.clock0 = SOFTDeviceClock.alcGetInteger64vSOFT(next.device, SOFTDeviceClock.ALC_DEVICE_CLOCK_SOFT);
    } else {
      next.clock0 = System.nanoTime();
    }
    if (video != null) {
      next.region = video;
      next.pad = pad;
      next.intervalTicks = intervalTicks;
      next.maxFrames = (int) (maxMs / (intervalTicks * 50L)) + 1;
      // on disk, not in the memory-backed state dir: a 600 s take at 10 fps is about 1 GB of JPEGs, all of a
      // typical 1 GiB /dev/shm. The frames only live until the CLI has made the video
      next.framesDir = Path.of(System.getProperty("java.io.tmpdir"), "agent-lens-" + System.getProperty("user.name"),
        stem + ".frames");
      deleteTree(next.framesDir);
    }
    next.tick0 = ClientThread.call(Ticks::client);
    next.frame0 = ClientThread.frame();
    // counts as a running request: full frame rate, no idle shutdown
    Lens.requestBegin();
    session = next;
    next.worker = new Thread(() -> work(next), "lens-record");
    next.worker.setDaemon(true);
    if (next.region != null) {
      next.writer = new Thread(() -> write(next), "lens-record-jpeg");
      next.writer.setDaemon(true);
      next.writer.start();
      next.grabbers = intervalTicks == 1 ? GRABBERS_AT_EVERY_TICK : 1;
      for (int lane = 1; lane < next.grabbers; lane++) {
        int own = lane;
        Thread helper = new Thread(() -> grab(next, own), "lens-record-" + own);
        helper.setDaemon(true);
        next.helpers.add(helper);
      }
    }
    next.worker.start();
    next.helpers.forEach(Thread::start);
    JsonObject json = new JsonObject();
    json.addProperty("recording", true);
    json.addProperty("out", out.toString());
    json.addProperty("audio", audio);
    json.addProperty("maxMs", maxMs);
    return json;
  }

  private static void silence(Path link, long device) {
    try {
      point(link, NOWHERE);
    } catch (IOException error) {
      Lens.LOG.error("cannot point {} back to /dev/null", link, error);
    }
    reopen(device);
  }

  /** Grabs lane 0 of the video frames, and ends a recording nobody stopped. */
  private static void work(Session current) {
    grab(current, 0);
    for (Thread helper : current.helpers) {
      try {
        helper.join(40_000);
      } catch (InterruptedException interrupted) {
        current.helpers.forEach(Thread::interrupt);
        if (current.writer != null) current.writer.interrupt();
        return;
      }
    }
    try {
      if (current.writer != null) current.pending.offer(DONE, 30, TimeUnit.SECONDS);
    } catch (InterruptedException interrupted) {
      current.writer.interrupt();
      return;
    }
    if (!current.stop) {
      Lens.LOG.warn("recording {} reached its maxMs {} and ended itself", current.out, current.maxMs);
      synchronized (Recorder.class) {
        if (session == current) {
          try {
            finished = finish(current);
            finished.addProperty("cappedAtMs", current.maxMs);
          } catch (RuntimeException error) {
            Lens.LOG.error("cannot finish recording {}", current.out, error);
          }
        }
      }
    }
  }

  /**
   * Grabs the frames of one lane at exact tick offsets: slots lane, lane + grabbers, ... With two lanes two grabs
   * are in flight, so every tick gets a frame although one grab takes longer than a tick.
   */
  private static void grab(Session current, int lane) {
    long began = System.nanoTime();
    int stride = current.grabbers;
    long slot = lane;
    while (!current.stop && System.nanoTime() - began < current.maxMs * 1_000_000L) {
      try {
        // the first frame of lane 0 fixes the region for all
        if (current.region == null || current.frameError != null || current.full()
          || (lane > 0 && current.rect == null)) {
          Thread.sleep(lane > 0 && current.rect == null ? 5 : 20);
          continue;
        }
        long target = current.tick0 + slot * current.intervalTicks;
        ClientThread.awaitUntil(() -> current.stop || Ticks.client() >= target, 10_000, "client tick " + target);
        if (current.stop) break;
        long grabFrom = System.nanoTime();
        Capture.Shot shot = current.rect == null ? Capture.shot(current.region, current.pad)
          : Capture.shot(current.rect.json(), 0);
        long ms = Math.round(current.ms());
        long grabMillis = (System.nanoTime() - grabFrom) / 1_000_000;
        if (current.rect == null) current.rect = shot.rect();
        // the JPEG is written on its own thread, so the next grab is not late by its 13-20 ms
        long waitFrom = System.nanoTime();
        current.pending.put(new Pending(shot.frame(), shot.rect(), ms, slot));
        current.count(grabMillis, (System.nanoTime() - waitFrom) / 1_000_000, current.pending.size());
        // a grab that took longer than its lane's turn skips the slots it missed instead of grabbing them back to
        // back (a racy read of a counter that only grows, without a round trip to the client thread)
        long now = (Ticks.client() - current.tick0) / current.intervalTicks;
        slot += stride;
        if (now > slot) slot += (now - slot + stride - 1) / stride * stride;
      } catch (InterruptedException interrupted) {
        return;
      } catch (RuntimeException error) {
        current.frameError = String.valueOf(error.getMessage());
      }
    }
  }

  /** Writes the grabbed frames until the grab loops have ended; each file is named by its slot. */
  private static void write(Session current) {
    while (true) {
      Pending next;
      try {
        next = current.pending.take();
      } catch (InterruptedException interrupted) {
        return;
      }
      if (next == DONE) return;
      if (current.frameError != null) continue;
      try {
        Images.writeJpeg(Images.crop(next.frame(), next.rect()),
          current.framesDir.resolve(String.format(FRAME_PATTERN, next.slot())), 0.9f);
        synchronized (current.written) {
          current.written.add(new long[] {next.slot(), next.ms()});
        }
      } catch (RuntimeException error) {
        current.frameError = String.valueOf(error.getMessage());
      }
    }
  }

  /** Renames the frames to 0, 1, 2, ... in slot order (what the CLI reads); returns their times. */
  private static List<Long> renumber(Session current) {
    List<long[]> frames;
    synchronized (current.written) {
      frames = new ArrayList<>(current.written);
    }
    frames.sort(Comparator.comparingLong(frame -> frame[0]));
    List<Long> times = new ArrayList<>();
    // slots only grow faster than indexes, so a target name is never a file still to be moved
    for (int index = 0; index < frames.size(); index++) {
      long slot = frames.get(index)[0];
      if (slot != index) {
        try {
          Files.move(current.framesDir.resolve(String.format(FRAME_PATTERN, slot)),
            current.framesDir.resolve(String.format(FRAME_PATTERN, index)));
        } catch (IOException error) {
          current.frameError = "cannot rename frame " + slot + ": " + error.getMessage();
          break;
        }
      }
      times.add(frames.get(index)[1]);
    }
    return times;
  }

  private static void awaitFrames(Session current) {
    if (current.writer == null) return;
    try {
      current.writer.join(30_000);
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    }
    if (current.writer.isAlive()) {
      current.frameError = "the JPEG writer did not finish within 30 s";
      current.writer.interrupt();
    }
  }

  /** Closes the file and frees the session; returns the recorded samples from the start mark on. */
  private static Wav end(Session current) {
    long clock1 = SOFTDeviceClock.alcGetInteger64vSOFT(current.device, SOFTDeviceClock.ALC_DEVICE_CLOCK_SOFT);
    session = null;
    Lens.requestEnd();
    silence(link(), current.device);
    try {
      Wav wav = Wav.read(current.raw);
      // the file starts with the reopen, where the start mark was read; the mixer ran on a little after the end mark
      int wanted = (int) Math.round((clock1 - current.clock0) * (double) wav.rate() / 1e9);
      return wav.slice(0, wanted);
    } catch (IOException error) {
      throw new ApiException(500, "cannot read the recording: " + error.getMessage());
    } finally {
      try {
        Files.deleteIfExists(current.raw);
      } catch (IOException ignored) {
      }
    }
  }

  public static synchronized JsonObject stop() {
    Session current = session;
    if (current == null && finished != null) {
      JsonObject result = finished;
      finished = null;
      return result;
    }
    if (current == null) throw ApiException.conflict("no recording is running (record start --out <file.gif|file.wav>)");
    current.stop = true;
    try {
      current.worker.join(40_000);
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    }
    return finish(current);
  }

  private static JsonObject finish(Session current) {
    awaitFrames(current);
    List<Long> frameMs = current.region == null ? List.of() : renumber(current);
    long ticks = ClientThread.call(Ticks::client) - current.tick0;
    long rendered = ClientThread.frame() - current.frame0;
    JsonObject json = new JsonObject();
    double durationMs;
    if (current.audio) {
      Wav wav = end(current);
      Analysis analysis = new Analysis(wav);
      try {
        wav.write(current.wavOut);
      } catch (IOException error) {
        throw new ApiException(500, "cannot write " + current.wavOut + ": " + error.getMessage());
      }
      String name = current.wavOut.getFileName().toString().replaceFirst("\\.[^.]+$", "");
      Path image = current.wavOut.resolveSibling(name + ".png");
      List<Analysis.Marker> markers;
      JsonArray sounds = new JsonArray();
      synchronized (current.sounds) {
        markers = List.copyOf(current.markers);
        current.sounds.forEach(sounds::add);
      }
      Images.writePng(analysis.image(name, markers), image);
      json.addProperty("file", current.wavOut.toString());
      json.addProperty("image", image.toString());
      json.addProperty("ticks", ticks);
      analysis.describe(json);
      json.add("sounds", sounds);
      durationMs = wav.durationMs();
    } else {
      long silentDurationMs = Math.max(1L, Math.round((System.nanoTime() - current.clock0) / 1e6));
      durationMs = silentDurationMs;
      session = null;
      Lens.requestEnd();
      json.addProperty("file", current.out.toString());
      json.addProperty("audio", false);
      json.addProperty("ticks", ticks);
      json.addProperty("durationMs", silentDurationMs);
    }
    if (current.region != null) {
      JsonObject frames = new JsonObject();
      frames.addProperty("dir", current.framesDir.toString());
      frames.addProperty("count", frameMs.size());
      frames.addProperty("pattern", FRAME_PATTERN);
      frames.addProperty("intervalTicks", current.intervalTicks);
      // how far the JPEG writer fell behind: a full queue made the grab loop wait
      frames.addProperty("queuePeak", current.queuePeak);
      frames.addProperty("queueWaitMs", current.queueWaitMs);
      // from the tick to the pixels in memory: what bounds the frame rate of one lane
      frames.addProperty("grabbers", current.grabbers);
      if (current.grabbed > 0) frames.addProperty("grabMsAvg", current.grabMs / current.grabbed);
      frames.addProperty("grabMsMax", current.grabMsMax);
      // frames the game rendered per second meanwhile: a grab waits for the next one, then for its readback
      frames.addProperty("renderFps", Math.round(rendered * 10_000.0 / Math.max(1, durationMs)) / 10.0);
      if (current.rect != null) frames.add("rect", current.rect.json());
      JsonArray times = new JsonArray();
      frameMs.forEach(times::add);
      frames.add("ms", times);
      if (current.frameError != null) frames.addProperty("error", current.frameError);
      json.add("frames", frames);
    }
    return json;
  }

  private static void deleteTree(Path dir) {
    if (!Files.isDirectory(dir)) return;
    try (Stream<Path> files = Files.walk(dir)) {
      files.sorted(Comparator.reverseOrder()).forEach(file -> file.toFile().delete());
    } catch (IOException ignored) {
    }
  }
}
