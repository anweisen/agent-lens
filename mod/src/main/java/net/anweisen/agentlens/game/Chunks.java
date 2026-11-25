package net.anweisen.agentlens.game;

import com.google.gson.JsonObject;
import net.anweisen.agentlens.http.ApiException;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientChunkCache;
import net.minecraft.client.renderer.LevelRenderer;
import net.minecraft.client.renderer.chunk.CompiledSectionMesh;
import net.minecraft.client.renderer.chunk.SectionRenderDispatcher;
import net.minecraft.server.level.ChunkTrackingView;
import net.minecraft.world.level.ChunkPos;

/**
 * Whether the world a shot shows is complete: every chunk within the effective render distance has arrived, and
 * every section the camera sees is meshed. The meshing queue alone empties while the server is still sending
 * chunks, which left holes in distant terrain.
 */
public final class Chunks {

  /** No chunk, mesh or graph change for this long: the server sends nothing more, take what is there. */
  public static final long STALL_MS = 5000;
  private static final int STABLE_FRAMES = 10;

  /**
   * renderDistance: the option, effective: what the client renders (the server's radius can lower it), expected and
   * loaded: chunks within it around the player, unmeshed: sections in view without a mesh, awaited: chunks the
   * occlusion graph waits for.
   */
  public record State(int renderDistance, int effective, int expected, int loaded, int unmeshed, int awaited,
    boolean queueEmpty) {

    public boolean done() {
      return loaded == expected && unmeshed == 0 && awaited == 0 && queueEmpty;
    }

    String progress() {
      return effective + "/" + loaded + "/" + unmeshed + "/" + awaited + "/" + queueEmpty;
    }
  }

  /** stalled: nothing changed for STALL_MS before it was done; ms: time waited. */
  public record Result(State state, boolean stalled, long ms) {

    public JsonObject json() {
      JsonObject json = new JsonObject();
      json.addProperty("renderDistance", state.renderDistance());
      json.addProperty("effectiveRenderDistance", state.effective());
      json.addProperty("chunks", state.loaded() + "/" + state.expected());
      if (state.unmeshed() > 0) json.addProperty("unmeshedSections", state.unmeshed());
      json.addProperty("complete", state.done());
      if (stalled) json.addProperty("stalled", true);
      json.addProperty("waitedMs", ms);
      return json;
    }
  }

  private Chunks() {
  }

  /** Client thread. Null outside a world. */
  public static State state(Minecraft minecraft) {
    if (minecraft.level == null || minecraft.player == null) return null;
    int effective = minecraft.options.getEffectiveRenderDistance();
    // the server sends around the player's chunk, wherever a fixed camera is
    ChunkPos center = minecraft.player.chunkPosition();
    ClientChunkCache cache = minecraft.level.getChunkSource();
    int expected = 0;
    int loaded = 0;
    for (int x = center.x() - effective; x <= center.x() + effective; x++) {
      for (int z = center.z() - effective; z <= center.z() + effective; z++) {
        // the cylinder the occlusion graph renders; servers send it plus one ring
        if (!ChunkTrackingView.isInViewDistance(center.x(), center.z(), effective, x, z)) continue;
        expected++;
        if (cache.hasChunk(x, z)) loaded++;
      }
    }
    LevelRenderer renderer = minecraft.levelRenderer;
    int unmeshed = 0;
    for (SectionRenderDispatcher.RenderSection section : renderer.visibleSections()) {
      if (section.getSectionMesh() == CompiledSectionMesh.UNCOMPILED) unmeshed++;
    }
    return new State(minecraft.options.renderDistance().get(), effective, expected, loaded, unmeshed,
      renderer.expectedChunks().size(), renderer.hasRenderedAllSections());
  }

  /**
   * API thread. Waits until the state is done for STABLE_FRAMES frames in a row. Returns early, stalled, when
   * nothing changed for STALL_MS (a server that never sends some chunks). Still changing after maxMs is a 408.
   */
  public static Result await(long maxMs) {
    Minecraft minecraft = Minecraft.getInstance();
    long started = System.nanoTime();
    State[] last = {null};
    String[] progress = {null};
    long[] changed = {started};
    int[] stable = {0};
    boolean[] stalled = {false};
    boolean[] over = {false};
    ClientThread.awaitUntil(() -> {
      State now = state(minecraft);
      if (now == null) throw ApiException.conflict("not in a world");
      last[0] = now;
      long time = System.nanoTime();
      if (!now.progress().equals(progress[0])) {
        progress[0] = now.progress();
        changed[0] = time;
      }
      if (now.done()) return ++stable[0] >= STABLE_FRAMES;
      stable[0] = 0;
      if ((time - changed[0]) / 1_000_000 >= STALL_MS) return stalled[0] = true;
      if ((time - started) / 1_000_000 >= maxMs) return over[0] = true;
      return false;
    }, maxMs + 10_000, "the chunks within render distance");
    long ms = (System.nanoTime() - started) / 1_000_000;
    State state = last[0];
    if (over[0]) {
      throw ApiException.timeout("timed out after " + maxMs + " ms waiting for the chunks within render distance "
        + state.effective() + " (" + state.loaded() + "/" + state.expected() + " chunks, " + state.unmeshed()
        + " sections in view without a mesh, still arriving): raise the timeout or lower the render distance");
    }
    return new Result(state, stalled[0], ms);
  }

  /** API thread. Null outside a world. */
  public static JsonObject awaitJson(long maxMs) {
    boolean inWorld = ClientThread.call(() -> Minecraft.getInstance().level != null
      && Minecraft.getInstance().player != null);
    return inWorld ? await(maxMs).json() : null;
  }
}
