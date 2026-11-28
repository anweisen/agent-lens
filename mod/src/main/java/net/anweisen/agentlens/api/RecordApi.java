package net.anweisen.agentlens.api;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import net.anweisen.agentlens.audio.Recorder;
import net.anweisen.agentlens.capture.Images;
import net.anweisen.agentlens.http.ApiException;
import net.anweisen.agentlens.http.Json;

final class RecordApi {

  private RecordApi() {
  }

  static JsonElement record(JsonObject body) {
    String action = Json.require(body, "action");
    if (action.equals("stop")) return Recorder.stop();
    if (!action.equals("start")) throw ApiException.bad("action must be start or stop");
    String out = Json.require(body, "out");
    if (!out.toLowerCase(java.util.Locale.ROOT).endsWith(".wav")) throw ApiException.bad("\"out\" must end in .wav");
    JsonElement video = Json.has(body, "video") ? body.get("video") : null;
    if (video != null && video.isJsonPrimitive() && video.getAsJsonPrimitive().isBoolean()) {
      video = video.getAsBoolean() ? new JsonPrimitive("full") : null;
    }
    int interval = Json.integer(body, "intervalTicks", 2);
    if (interval < 1 || interval > 200) throw ApiException.bad("intervalTicks must be 1-200");
    JsonObject world = null;
    if (video != null) {
      // the video's region decides, like a capture's
      JsonObject shot = new JsonObject();
      shot.add("region", video);
      if (Json.has(body, "chunks")) shot.add("chunks", body.get("chunks"));
      world = CaptureApi.awaitWorld(shot);
    }
    long maxMs = Json.integer(body, "maxMs", (int) Recorder.DEFAULT_MAX_MS);
    if (maxMs < 1000 || maxMs > Recorder.LIMIT_MS) throw ApiException.bad("maxMs must be 1000-" + Recorder.LIMIT_MS);
    int pad = Math.max(0, Json.integer(body, "pad", 0));
    JsonObject started = Recorder.start(Images.outPath(out), video, interval, pad, maxMs);
    if (world != null) started.add("world", world);
    return started;
  }
}
