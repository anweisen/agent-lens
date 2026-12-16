# agent-lens mc: CLI reference

A real Minecraft client driven from the command line, for looking at what a plugin, mod or datapack change does
and for before/after screenshots in pull requests. Written for an agent: every command is one shot, prints compact
text (raw JSON with `--json`), and exits non-zero with the reason on stderr.

- `agent-lens mc ...`: this file.
- `agent-lens web ...`: web pages, see [usage-web.md](usage-web.md).
- `agent-lens pr ...`: images into a pull request, see [forges.md](forges.md).
- `agent-lens doctor`: prerequisites, one line per check. `agent-lens help mc|web|pr`: command lists.
- Config file: [config.md](config.md).

The HTTP API behind `agent-lens mc` (fields, regions, results) is [api.md](api.md). The CLI adds little to it: a
command is `POST /<command>` (GET for `screen`, `hud`, `regions`, `status`) and flags are the body fields. Only
`connect` does more (server names, session, resource pack, login retry).

## Lifecycle

- **Auto-start.** The first API command starts the client if it is not running (downloads on first use, then about
  10 s to the title screen) and waits until the API answers. `agent-lens mc start` is never required.
- **Idle exit.** The client stops itself 10 minutes after the last API request (`idleMinutes`). Nothing else runs:
  no daemon, no server. `agent-lens mc stop` ends it at once, `agent-lens mc quit` asks it to shut down cleanly.
- **Footprint while running:** about 1.2 to 1.7 GB RSS, about 6 % of one core while nothing is asked of it (10 fps
  between requests, 60 around them; 4 cores max, `-Xmx3G`), hardware rendering on the GPU render node without a
  display server. Stop it when the evidence is done instead of waiting for the idle exit.
- A local world is saved by `disconnect`, `quit`, the idle exit and also by `stop` (the client handles the signal).
- **Files:** the CLI and the client talk over loopback HTTP; files are only state and results. Runtime state
  (`client.json`, `mod.json`, a start lock) lives in memory (`$XDG_RUNTIME_DIR/agent-lens`, else
  `/dev/shm/agent-lens-<uid>`). The client log is `~/.local/state/agent-lens/client.log`: on disk so that it is
  still there after a crash, and truncated at every client start, so it never holds more than one run. Game
  directory `~/.cache/agent-lens/game` (worlds, `mods/`, `options.txt`). A capture writes one PNG; a scene run
  writes its captures plus one `manifest.json` and nothing per step (measured: 3 captures, 4 files, 58 KB).
- **Second instance:** `AGENT_LENS_STATE_DIR=<dir> AGENT_LENS_GAME_DIR=<dir> agent-lens mc ...` runs an independent
  client (own port, log, worlds, mods). Put the lens jar into `<game dir>/mods/`. Downloads stay shared.

```sh
agent-lens mc status        # process, session, and the game state when the API is up; "not running" + exit 1
                            # otherwise (state files left by an idle exit, quit or crash are removed)
agent-lens mc logs -n 80    # tail of the client log
agent-lens mc stop
```

## Commands

Mapping rule: `--gui-scale 4` is `guiScale: 4`; a flag starting with `hover`, `create`, `fixed` or `window` goes
one level down (`--hover-slot 13` is `hover: {slot: 13}`); a flag without value is `true`; `1,64,-3` is a number
list; a value starting with `{` or `[` is JSON. Unknown flags are passed through, so a new API field needs no CLI
change. A flag takes the next argument as its value unless it is a known switch (`--clear`, `--shift`, `--none`,
`--hold-hud`, `--toasts`, ...): a switch only takes `true` or `false`, so `type --clear new text` works. For a
new boolean field write `--flag=true`. `--out`, `--before`, `--after` are made absolute. CLI-only flags: `--json`,
`--no-start` (fail instead of starting the client), `--http-timeout <s>`.

```sh
# world
agent-lens mc singleplayer evidence --create-flat --create-creative   # opens the world, creates it if missing
agent-lens mc connect dev                  # a configured server name (or its exact host:port)
agent-lens mc disconnect                       # leaves the world or server, saves a local world
agent-lens mc wait ready                       # world joined, packs applied, hand at rest, every chunk within
                                               # render distance there and meshed (prints world: ... chunks)
agent-lens mc wait screen [match] --timeout-ms 10000    # match: part of the screen's class name or title
agent-lens mc wait noscreen | wait ticks 20
agent-lens mc wait chat 'Gave \d+ '            # regular expression, lines since the last chat command (--from-now)
agent-lens mc resourcepack ~/packs/server-pack    # local pack on top; --clear removes it

# act
agent-lens mc chat /punish history Notch       # prints the feedback lines; text after "--" is literal: chat -- --x
agent-lens mc chat --clear                     # empties the chat HUD
agent-lens mc key escape                       # key e | key key.inventory down; escape without a screen = pause menu
agent-lens mc type Klinge des Nordens          # into the focused or first text input; --widget Name, --clear
agent-lens mc click --slot 13 [--button right] [--shift] [--double]    # or --x 120 --y 80, or --widget Done
agent-lens mc click --item 'Private Server'    # by item name (case-insensitive regex) instead of a slot number
agent-lens mc hover --slot 13                  # virtual mouse, makes the tooltip render; --none clears it
agent-lens mc hover --item Minuten             # prints the hovered item and its tooltip lines
agent-lens mc hover --text ':smile:'           # onto text drawn on screen (chat component, dialog); also click --text
agent-lens mc use block | attack entity | hotbar 0
agent-lens mc look --yaw 90 --pitch 0          # or --at 10,64,-3
agent-lens mc camera back --fixed-pos 0,70,0 --fixed-yaw 180 --fixed-pitch 10 --fov 70 --hide-hud
agent-lens mc camera --fixed-pos 3,66,3 --fixed-at 0.5,65,0.5    # look-at instead of yaw and pitch
agent-lens mc camera --reset                   # also: --hide-hand, --hide-player
agent-lens mc settings --gui-scale 2 --window-w 1280 --window-h 720 --time freeze
agent-lens mc settings --language de_de        # client language (reloads, is saved, the server is told)
agent-lens mc settings --render-distance max   # landscape: as far as the server sends; 4 for a local view
agent-lens mc settings --hold-hud              # action bar and title stay instead of fading; --hold-hud false ends it

# read (use these, never a screenshot, to see which screen is open and what is on it)
agent-lens mc screen --brief   # title, widget labels, one "slot  item name" line per named container item
agent-lens mc screen        # everything: rects, lore and tooltip lines of every slot
agent-lens mc expect --screen Timer --item Minuten --tooltip 'Shift'   # waits up to --timeout-ms 5000 until all
                            # hold, else exit 1 and one line with what is there instead; also --no-screen,
                            # --widget RE, --chat RE, --text RE (any drawn text). Replaces "wait + look".
agent-lens mc texts         # every text drawn right now with its GUI position: dialogs, books, chat, tooltips
agent-lens mc hud           # chat lines, action bar, title, boss bars, sidebar; --lines 50 for more chat
agent-lens mc regions       # region rects that can be captured right now

# capture
agent-lens mc shot tooltip --item Minuten --gui-scale 3 --out shots/tooltip.png   # the evidence shot, see below
agent-lens mc capture screen --out shots/menu.png --pad 8
agent-lens mc capture screen tooltip --hover-slot 13 --gui-scale 4 --out shots/tooltip.png   # union of two regions
agent-lens mc capture actionbar --pad 8 --gui-scale 3 --out shots/actionbar.png
agent-lens mc capture '{"x":0,"y":0,"w":400,"h":300}' --out shots/corner.png
agent-lens mc frames full --count 20 --interval-ticks 2 --format gif --out shots/particles.gif
agent-lens mc compose --before a.png --after b.png --out ab.png --labels Vorher,Nachher --layout row --scale 2

# recording (GIF default for silent motion; WAV/MP4 when sound is needed; see "Recording" below)
agent-lens mc record start --out shots/pet.gif --expect-ms 16000       # silent clip: inline GIF <= 9 MB (default)
agent-lens mc record stop                                              # pet.gif (no WAV/waveform, works with pr evidence)
agent-lens mc record start --out shots/jingle.wav [--video hotbar]     # sound (+ MP4 with --video)
agent-lens mc record stop                                              # jingle.wav + jingle.png (+ jingle.mp4)
agent-lens mc record start --out ev/take.wav --video --expect-ms 180000  # a 3 minute sound take: planned MP4 <= 9 MB
agent-lens mc record stop --trim -168                                  # keep the first 168 s only

# anything else
agent-lens mc api GET /status
agent-lens mc api POST /settings guiScale=3 window.w=800 window.h=600    # or one JSON argument, or @body.json
```

Regions: `full`, `screen`, `slot:<n>`, `slots:<a>-<b>`, `tooltip`, `screen+tooltip`, `widget:<label>`, and the HUD
parts `chat`, `actionbar`, `title`, `sidebar`, `bossbar`, `hotbar`, `status` (hotbar with hearts, food,
experience), `tablist`, `effects`, `crosshair`. A region that is not on screen is an error that names the regions
that are.

Things the API does that are easy to miss:

- **`--pad` defaults to 0** (framebuffer pixels). A little padding (8) reads better in a pull request.
- **`--gui-scale` on a capture** applies to that shot only and is the sharp way to enlarge GUI evidence. GUI space
  is window / scale: at 1280x720, scale 4 leaves 320x180 GUI pixels, and a creative inventory or a tall tooltip is
  cut off at the frame edge. Enlarge the window first: `settings --window-w 1600 --window-h 1200`.
- **Chat lines are left out of a capture** unless a region is `chat`, also from `full`, pixel rects, `frames` and
  `record --video`: the feedback of the commands that set the view up (`/tp`, `/gamemode`, `/time`) would cover the
  player or the scene, overlap the action bar and differ between runs. `--chat true` keeps them in any shot.
- **Showing chat messages: `capture chat`** (chat closed, the way a player sees incoming messages). For that shot
  the tool does two things the game would not: the lines are drawn as they were when the newest one arrived, even
  if the 10 s after which closed chat hides them are long over, and every HUD part that can lie on top of them
  (action bar, title, item name, crosshair, sidebar, tab list, boss bar, effects) is left out unless the region
  list names it (`capture chat actionbar`). A `full --chat true` shot stays plain vanilla: lines fade, the action
  bar overlaps them. `settings --hold-hud` keeps the lines in every shot. Run `chat --clear` first so only the messages under
  test are there.
- **The chat input field belongs in a shot only when the change is about typing**: command suggestions, tab
  completion, a prefilled command from a click event, clickable or hoverable text (hover needs open chat), chat
  history beyond the last lines. Then `key t` (or `key /`), `type ...`, `capture chat`: with the chat open the
  region is the lines plus the input field and its suggestion popup. For "the server sent this message" keep it
  closed.
- **`chat` returns the feedback** of a command (`chat: [...]`), including errors such as an unknown command, so a
  scene step can be checked without a capture. `wait chat <regex>` waits for a later line.
- **Slot indices are those of the open menu.** In a creative inventory they are not the survival ones (slot 36 is a
  creative tab entry, not the first hotbar slot): read them from `agent-lens mc screen`.
- **Toasts are off** (advancements, recipes, "Chat messages can't be verified"), **the text cursor is not drawn**
  and the held item name popup is off, all for reproducible shots: `settings --toasts`, `--text-cursor`,
  `--item-name` turn them on.
- **The hand:** `singleplayer`, `connect`, `hotbar` and `wait ready` return when the first-person hand has stopped
  moving. After a `/give` into the selected slot add `wait ready`. The held item is drawn at vanilla size (it is
  large at 16:9); `camera --hide-hand` removes it from a shot.
- **A chest lid** is still opening when the chest screen appears and shows around the panel with `--pad`:
  `wait ticks 20` first.
- **Text output escapes characters a terminal cannot show** (private-use glyphs of a server pack, control
  characters) as `\u{f200}`. `--json` prints the raw text; `screen` also returns `titleJson`.

### World shots and render distance

A shot of the world (`capture full`, no region, a pixel rect, `frames` and `record --video` on those) waits until
every chunk within the render distance has arrived and the sections in view are meshed, so distant terrain has
no holes; GUI and HUD shots do not wait. The answer says what the picture holds:

```
world: {renderDistance=12 effectiveRenderDistance=12 chunks=533/533 complete=true waitedMs=7349}
```

`complete=false stalled=true` (scene output: `CHUNKS MISSING`) means nothing arrived for 5 s: the server sends no
more, the picture has holes. `wait ready` does the same wait before anything else is done in the world.

The render distance decides what the picture can show and how long the wait takes (Paper sends 75 chunks a
second: 4 is under a second, 12 about 7 s after a join, singleplayer 32 about 30 s). Set it in the scene, before
the world shot, as far as the shot needs and no further:

| Shot | `settings --render-distance` |
|---|---|
| menus, tooltips, chat, HUD parts | leave it, nothing waits for chunks |
| a local change: a block, an entity, particles, an NPC near the camera | `4` (clear to about 55 blocks, then fog); one more per 16 blocks the frame must show beyond that |
| a landscape, a map overview, anything far away | `max` |

`max` is 32, and the server's view distance caps what arrives: the answer's `effectiveRenderDistance` is what
the client renders (`renderDistance: 32, effectiveRenderDistance: 12` = the server sends 12). In singleplayer
the integrated server follows the client, so `max` is 32 there. The distance stays until changed or the client
stops; a client starts with the config's `renderDistance` (12). Chunks arrive around the player, not around a
fixed camera: teleport the player to the place first.

### Local resource pack

A server that sends no resource pack (a local test server, for example) renders custom font glyphs as boxes.
Apply the pack locally:

```sh
agent-lens mc resourcepack ~/packs/server-pack   # directory with pack.mcmeta, or a .zip
#   pack: file/agent-lens-local   reloaded: true   ms: 3230
agent-lens mc resourcepack --clear
```

The pack is copied into the game directory, enabled above all other packs and the command returns when the
resources are reloaded (about 3 s). Repeating it with an unchanged pack costs nothing. It lasts until `--clear` or
until the client stops. To have `connect` apply it before joining, set it per server:

```json
{ "servers": { "dev": { "host": "127.0.0.1", "port": 25565, "auth": "offline",
                        "resourcePack": "~/packs/server-pack" } } }
```

### Recording (silent GIFs and sound)

`record` captures frames over time (with actions, waits or commands in between) and/or what the game mixes (48 kHz
stereo). Start it **before** the action, stop it when the sequence is over.

**Silent clips default to GIF (`--out <file>.gif`),** because animated GIFs render natively inline via `![alt](url)` in
PR descriptions on OneDev, GitHub, GitLab and Forgejo (OneDev does not render `<video>` attachments inline, and GitHub
only renders MP4s uploaded through its web UI/`gh --attach`, not via REST/branch URLs). Use MP4 (`--out <file>.wav
--video` for sound, or `--out <file>.mp4` for a long silent cinematic that cannot fit in 9 MB as a GIF) only when
sound is needed or a clip is too long for GIF.

```sh
# Silent clip (default: animated GIF, no WAV/waveform, works directly with "pr evidence")
agent-lens mc record start --out shots/pet.gif [--video hotbar] --expect-ms 16000
# ... trigger the animation or run commands ...
agent-lens mc record stop [--trim 0-16]
#   file: shots/pet.gif   video: shots/pet.gif   videoMb: 3.1   durationMs: 15300
#   encode: {format=gif width=1280 height=720 fps=20/1 attempts=1 targetMb=9 seconds=15.3 videoMb=3.1}

# Sound (and optionally sound + MP4 video)
agent-lens mc record start --out shots/jingle.wav          # add --video [region] for picture + sound (MP4)
agent-lens mc chat /playsound minecraft:block.note_block.pling master @s
agent-lens mc wait ticks 20
agent-lens mc record stop
#   file: shots/jingle.wav   image: shots/jingle.png   durationMs: 1355   peakDb: -13.2   silent: false
#   onsets: [{ms=50 db=-13.9}]                     where sound starts in the recording (measured)
#   sounds: [{ms=43 tick=1 id=minecraft:block.note_block.pling source=master volume=1 pitch=1 pos=[...]}]
```

- **Output format follows `--out`:**
  - `*.gif`: silent video (`audio: false`, `video` defaults to `full`), encoded as a looping GIF with ffmpeg
    (`palettegen=stats_mode=full` + ordered Bayer dithering + `diff_mode=rectangle`). Writes only `<file>.gif` (no
    WAV or waveform PNG), so `pr evidence` uploads and embeds it directly as an image. Does not require OpenAL.
  - `*.wav`: records sound (`<file>.wav` + waveform `<file>.png`). With `--video [region]` also encodes `<file>.mp4`
    with audio.
  - `*.mp4`: silent MP4 by default (`audio: false`, `video` defaults to `full`); pass `--audio` to also record
    `<stem>.wav` + waveform and mux AAC audio.
- **Read the sound result, you cannot listen.** `sounds` lists every sound the game started (id, resolved file,
  category, volume, pitch, position) with its time in the recording; `onsets` are the moments the level actually
  rises, `firstSoundMs`/`lastSoundMs` the audible span. A sound becomes audible 3 to 25 ms after its `sounds`
  entry (the first use of a sound file loads it). `silent: true` means nothing was audible.
- **Timing.** For sound recordings, times come from the sound device's sample clock (exact to about 5 ms). For silent
  recordings, times come from `System.nanoTime()`. `ms 0` is the moment `record start` returned. For a tight sequence
  let the server or one command produce it, and use `wait ticks` between steps rather than `sleep`.
- **`<name>.png`** (sound recordings only) is the waveform: grid line per tick (labelled every 10), orange markers for
  the game's sounds (`x2` = pitch), red ticks for onsets. Drawn relative to the loudest sample; the header names the
  real peak. This is what goes into a before/after table, with the recording linked next to it.
- **`--video [region]`** (default `full`; implied by `.gif`/`.mp4`) grabs a frame every `--interval-ticks`. Unset,
  the expected length picks it (`--expect-ms`, else `--max-ms`, else 120 s): 1 (20 fps) for short takes (up to 30 s
  for GIF, ~40 s for MP4), else 2 (10 fps). The start result names it under `capture`. Frames are JPEG files in
  `/tmp/agent-lens-<user>/<name>.frames/` (on disk: a 600 s take at 10 fps is about 1 GB, all of a typical 1 GiB
  `/dev/shm`). The stop result's `frames` says what was reached: `fps` vs `askedFps`, `maxGapMs`, `grabMsAvg`,
  `renderFps`. With ffmpeg (config `ffmpeg`, else on PATH, else `~/.local/bin/ffmpeg`) the result is `<name>.gif` or
  `<name>.mp4` and the frames are deleted; without it they stay (the result names the directory) and the result says
  `videoSkipped`.
- **Encoding** (flags of `record start` or `record stop`, stop wins): by default the GIF or MP4 is sized for a forge
  upload, `--target-mb 9` (OneDev and GitHub free take 10 MB).
  - **GIF:** tries a quality ladder from sharpest/smoothest down (`720p@20 -> 540p@20 -> 540p@10 -> 480p@10 ->
    360p@10 -> 360p@6.7 -> 270p@5`, bounded by the recorded size/fps) and stops on the first rung that fits
    `--target-mb` (oversized rungs abort early via `-fs`). Fixed-camera clips (15-25 s) typically fit `720p@20fps` in
    3-5 MB on attempt 1; high-motion clips step down cleanly to `540p@10fps` or `480p@10fps`. `--target-mb off` keeps
    the native size and rate. `--trim FROM-TO`, `--scale H|off` and `--fps 20|10|6.7|5` work the same as for MP4.
  - **MP4:** first encodes at crf 30 at the recorded size and rate and keeps that when it fits (short takes, small
    regions; the encode stops at the target size otherwise, so a long take loses little time). Else the **planner**
    picks a two-pass x264 encode from the bitrate the target leaves (target minus 5 %, spread over the length, minus
    the audio when present): height, frame rate, preset, tune and audio bitrate, see "Recording size and quality"
    below. `--crf N` (x264, higher = smaller) switches to a constant quality of unknown size; `--target-mb off` is
    `--crf 30`. `--trim FROM-TO` in seconds (`30-200`, `-168`, `30-`) cuts the take first, so a tail spent back in game
    costs no bitrate. MP4 overrides: `--scale H|off` (only ever down), `--fps 20|10|6.7`, `--preset P`, `--tune
    animation|none|...`, `--audio-bitrate 96k`. H.264 (+ AAC when audio is recorded), yuv420p, `+faststart`.
  - The result adds `videoMb` and `encode` (`format`, dimensions, `fps`, ...), and `videoWarning` when the file is
    still over the target (trim, lower `--scale`, or use `.mp4` for very long silent clips).
- **Length:** `--max-ms` (default 120000, up to 600000; `--expect-ms N` sets it to 1.2 N + 10 s). A recording that
  reaches it ends itself and is kept: the next `record stop` returns it with `cappedAtMs` (stop soon: an idle-out of
  the client loses the result, not the files). Between recordings nothing is written.
- Background music is off (`soundCategory_music` 0), every other category plays.
- Two waveforms of the same scene are never pixel-identical (command timing), so `scene compare` always reports
  a recording as changed: compare the `onsets` and `sounds` of the two manifests.

### Recording size and quality

The planner (`PLAN` in `cli/mc/video.mjs`) works in bits per pixel and frame (bppf) at the output size and rate, so
it fits any region. Its thresholds come from VMAF on a real 168 s cinematic take (1280x720, 10 fps, text cards and a
night camera flight), scored at the 800 px PR embed width and fullscreen, two-pass x264 (~ = interpolated
between measured rates). For a full-window take and the default 9 MB:

| length | encode | VMAF 800 px / fullscreen |
|---|---|---|
| up to ~40 s | 20 fps capture; crf 30 when it fits, else 720p 20 fps slow | |
| 60 s | 720p 10 fps, 1044k, slow | 95.7 / 91.9 |
| 120 s | 720p, 474k, veryslow | 87.9 / 79.8 |
| 180 s | 540p, 284k, veryslow | ~82 / 67 |
| 240 s | 480p, 221k, aac 64k | ~77 / 60 |
| 300 s | 480p, 164k, aac 64k | ~70 / 53 |
| 420 s | 360p, 99k, aac 64k | ~60 / 42 |
| 600 s | 360p, 66k, aac 48k | 50.7 / 34.6 |

- **Height:** the largest of 720/540/480/360 whose bppf reaches its floor (0.050 / 0.048 / 0.0366), chosen by the
  mean of both scores. At the same bits a smaller picture wins once the rate is low: 300k gave 720p 79.2/69.3,
  540p 83.1/67.9; 132k gave 540p 63.4/48.2, 360p 68.2/49.6. Text cards stay readable at 360p (GUI scale 2).
- **Frame rate:** 20 fps only from bppf 0.085 (takes up to ~40 s): scored on the shared frames, a 20 fps encode
  lost 3-4 VMAF per frame at 1.5x the bits; smoothness is its only gain. 6.7 fps is never chosen: dropping every
  third frame lost 15-25 VMAF at every rate.
- **Preset:** veryslow + tune animation below bppf 0.1 (+1.3 to +1.6 VMAF over slow at 90k-300k, p5 +4); above it
  slow (+0.5 at 1044k, 2.5x faster). Tune animation helped at every rate, tune film / aq-mode 3 / long keyint not.
  A 600 s take encodes in about a minute.
- **Audio:** AAC 96k while the target leaves 300k or more in total, 64k from 160k, else 48k (64k instead of 96k
  bought ~1.8 VMAF at 168 s). H.264 + AAC only: HEVC/AV1 scored higher but do not play inline everywhere.
- End to end on the real 240 s take: the old default (720p slow, 189k) 73.6 / 63.4 (5th percentile 32 / 16), the
  plan (480p veryslow animation, 221k + aac 64k) 85.5 / 70.3 (57 / 35), 8.64 MB each.

## Servers and the production guard

The client can only join servers listed in the config, each with explicit host **and** port:

```json
{
  "servers": {
    "dev": { "host": "127.0.0.1", "port": 25565, "auth": "offline" },
    "staging": { "host": "play.example.net", "port": 25566, "auth": "microsoft" }
  }
}
```

There are no built-in servers: without this section only singleplayer works, and `connect` says so. `connect`
takes a configured name or its exact `host:port`. A bare host is always refused: without a port the client would
follow the SRV record, which can end on production. The mod enforces the same list (`-Dagentlens.allow`, only the
servers that fit the session of the running client). Do not add production.

`auth` is the session the client needs. A client runs with one session for its lifetime:

- `offline`: player `agent_lens` (config `username`), no requests to the Mojang services. Default for auto-start
  and singleplayer.
- `microsoft`: a real account from the login cache. `connect staging` starts the client that way. If a client with
  the other session is running, the command fails and names `--restart`, which stops and restarts the client.

Right after a Microsoft-session start the session server can refuse the login (`Failed to log in: Status: 429`),
and a proxy refuses quick reconnects ("You are logging in too fast"). `connect` retries both up to three times,
20 s apart, and says so on stderr; this holds for a scene's `connect` step too.

## Account

- Online-mode servers need a legitimately owned Minecraft account. `agent-lens mc login` is the one command that
  starts a login: it prints a device code and a URL, the owner of the account signs in in a browser, and the
  tokens are stored in the login cache (`~/.config/agent-lens/auth`, config `account.cacheDir`).
- Every other command only refreshes that login silently. If it cannot be refreshed, the command fails and says
  so; then ask the user to run `agent-lens mc login`. Never start a login on your own.
- `account.name` in the config pins the expected profile name: a cache holding another account is refused. Without
  it any account is accepted and its name is printed when the client starts.
- **One account, one session.** The same account online twice kicks one of the two. Programs that use the account
  can be listed in `account.conflicts`; an online `connect` is refused while one of them runs. `--force` only if
  that process is known to be offline. Sharing a login cache with such a program: [config.md](config.md).
- The access token exists only in the cache and in the java command line of the running client. `agent-lens mc
  command` prints `<redacted>`. Never paste a process listing of the client into a report.
- Use the real account only where it is needed (online-mode servers). Develop the scene in singleplayer or on an
  offline test server first.

### shot: the evidence capture

`mc shot <target>` is `capture` with the defaults evidence needs, in one call: it hovers the item by name, waits
for the tooltip, crops to what the game really drew, and enlarges the window for the shot when the content would
not fit at the wanted GUI scale (`fit`), so a long lore or a large menu is never cut off.

| Target | Picture |
|---|---|
| `menu` (default) | the open screen's panel |
| `tooltip` | only the tooltip of `--item NAME` / `--slot N` / `--widget L` / `--text RE` (a chat hover: open the chat first) |
| `item` | the slot and its tooltip |
| `menu+tooltip` | panel and tooltip together |
| `menu-title` | a container's title as the frame shows it (see below) |
| `menu-head` | the title across the panel's full width, down to just below it: the title in proportion to the menu (evidence for a title change) |
| `panel` | a container's panel alone, without what the screen draws around it |
| anything else | that region: `chat`, `actionbar`, `sidebar`, `title` (the HUD title), `hotbar`, ... |

```sh
agent-lens mc shot tooltip --item Minuten --gui-scale 3 --out ev/tooltip.png
#   ev/tooltip.png  427x177  guiScale 3
#   fitted: the window was 854x598 for this shot
#   hovered: slot 36 Minuten
#     | Minuten
#     | Linksklick +1
#     | Shift + Linksklick +10
```

The printed lines are what the picture shows: check them instead of opening the PNG, and open only the final
comparison. `CLIPPED: ...` means the content is larger than the largest window: lower `--gui-scale`. Defaults:
`--pad 8`, `--fit true`; every `capture` flag works.

**Container titles are measured from the frame.** A resource pack's text shader may draw the title somewhere
else than its layout says (a title plate lifted above the panel), which no layout bounds show. For a `screen` or
`menu-title` region the shot renders two more frames, one without the title and one with it again, and takes
the pixels the title changes (minus those that changed anyway). `screen` grows to include them; `menu-title` is
exactly them, so its width follows the title's real length. A measured title touching the window edge is
reported as `CLIPPED: menu-title`. Every capture with an open screen also reports `screenTitle`: the title as
text without private-use glyphs, what a before/after check compares when a change is in the title.

## Scenes

One JSON file per piece of evidence, replayed unchanged against the base build and the PR build. A step is an
object with one key: the command name and its body (a plain value fills the first positional field).

```json
{
  "name": "punish-history",
  "steps": [
    { "connect": "$server" },
    { "wait": "ready" },
    { "settings": { "guiScale": 2, "time": "freeze" } },
    { "chat": "/punish history Notch" },
    { "wait": { "for": "screen", "timeoutMs": 10000 } },
    { "capture": { "region": "screen", "name": "history", "pad": 8 } },
    { "capture": { "region": ["screen", "tooltip"], "name": "history-tooltip", "hover": { "slot": 13 },
                   "guiScale": 4 } },
    { "key": "escape" }
  ]
}
```

- Steps: every API command (`singleplayer`, `connect`, `resourcepack`, `chat`, `type`, `wait`, `hover`, `click`,
  `camera`, `settings`, `capture`, `frames`, ...), plus `{"sleep": <ms>}` and
  `{"api": {"method": "POST", "path": "/x", "body": {}}}`.
- `{"shot": {"target": "tooltip", "item": "Minuten", "name": "minutes"}}`: `mc shot` as a step, file
  `<out>/minutes.png`. Prefer it over `capture` with slot numbers: a name survives a menu being rearranged.
- `{"expect": {"screen": "Timer", "item": "Minuten"}}`: fails the run with a text message when the scene is not
  where it should be (wrong menu, missing permission, item gone), instead of capturing the wrong thing. Put one
  after every step that opens a screen; it waits like `wait` does, so no extra `wait` or `sleep` is needed.
- `{"include": "route.json"}`: the steps of another scene in place, relative to the including file (`~/` works).
  Keep the way to a place (join, open the menu, `expect` it) in a route file and include it from every evidence
  scene for that place.
- `{"resourcepack": "<path>"}` resolves a relative path against the working directory; `~/` is expanded.
- `capture` and `frames` need `name`; the file is `<out>/<name>.png` (`.gif` for gif frames). No `out` field.
- `{"record": {"action": "start", "name": "pet", "video": "full"}}` ... `{"record": "stop"}` records a silent clip
  as `<out>/pet.gif` (default for video without `"audio": true`; `"format": "mp4"` for silent MP4), which `pr evidence`
  embeds directly as an inline image. Without `"video"` (or with `"audio": true`), it records sound: `<out>/jingle.wav`,
  waveform `jingle.png`, and with `"video"` also `jingle.mp4`.
- `{"connect": "$server"}` takes the server from `--server`; `--server` also overrides a fixed name.
- Prefer `wait` steps over `sleep`: a wait returns when its condition is visible.
- A scene must bring the world into its start state itself (`/clear`, `/gamemode`, `/setblock`) before the first
  capture: the second run starts from what the first one left behind.

```sh
agent-lens mc scene run scenes/history.json --out evidence/before --server dev
#   ok   6 capture history.png  640x440  rect 320,100 640x440
#   8 steps, 0 failed, 2 captures -> evidence/before/manifest.json
```

The run stops at the first failing step (`FAIL <index> <step> <error>`, exit 1); `--keep-going` runs the rest.
A failure also prints the last chat lines (the server's answer: no permission, unknown command) and the command
to resume: fix the step, then `scene run ... --from <index>` continues from where the client stands, keeping the
earlier captures of the manifest in `--out`. `CLIPPED: <capture> (<region>)` at the end names pictures with
content cut off.

**Writing a new route: record it, do not write it from the code.** `mc scene record start <scene.json>
[--include route.json]` turns recording on (state in the state dir); from then on every `mc` action that succeeds
(`chat`, `click`, `expect`, `wait`, `shot`, ...) is appended as a step, read-only lookups (`screen`, `hud`) are
not. A command that fails is not recorded, so the file only holds steps that worked against the live server.
`shot`/`capture` steps take their `name` from `--out`. `scene record stop` ends it; then replay the file.
`manifest.json` lists every step (`ok`, `ms`, `error`) and per capture the API result (`width`, `height`, `rect`,
`regions`, `guiScale`).

```sh
agent-lens mc scene compare --before evidence/before --after evidence/after --out evidence/compare
#   changed  history  -> history.compare.png
#   same     hotbar  -> hotbar.compare.png
#   2 pairs, 1 changed, 0 failed -> evidence/compare/compare.json
```

For every PNG name present in both directories this writes `<name>.compare.png` (labelled side by side, composed
by the mod) and reports `same` (byte-identical files) or `changed`. `--labels A,B` (default `Vorher,Nachher`,
German for before and after), `--layout row|column`,
`--scale N`. With `--pixel-diff` the comparison runs through `agent-lens web compare` instead (Docker, no client):
changed pixel counts, bounding box and `<name>.diff.png`.

## Worked example: before/after for a plugin change

```sh
# 0. once per machine
agent-lens doctor

# 1. write the scene while exploring on the PR build
agent-lens mc connect dev && agent-lens mc wait ready
agent-lens mc chat /punish history Notch && agent-lens mc expect --screen History
agent-lens mc screen --brief                           # titles and item names, as text
agent-lens mc shot menu+tooltip --item Notch --gui-scale 4 --out /tmp/try.png    # prints the tooltip lines
#    then put the steps into scenes/history.json

# 2. base build: check out the target branch, build, deploy to the test server, then
agent-lens mc scene run scenes/history.json --out evidence/before --server dev

# 3. PR build: check out the PR branch, build, deploy to the test server, then
agent-lens mc scene run scenes/history.json --out evidence/after --server dev

# 4. into the pull request: a Vorher/Nachher table at the end of the description
agent-lens mc stop
agent-lens pr evidence --repo owner/name --pr 42 --before evidence/before --after evidence/after

# later, when the change was reworked: only step 3 again, then
agent-lens pr evidence --repo owner/name --pr 42 --after evidence/after     # replaces the Nachher cells only
```

"Before" is the target branch and does not change while the pull request is open: record it once. `scene compare`
is for looking at pairs locally (stitched image, `same`/`changed`); the table needs neither it nor its output.
A route scene shared by several evidence scenes should set what it depends on in its first steps
(`{"settings": {"language": "de_de"}}` before `connect`) instead of relying on what the last run left behind,
and a scene may start with `{"disconnect": {}}` on a stopped client: the step is a no-op then.

Singleplayer variant (client-side or datapack-level changes, or a plugin that is not involved): replace the
connect step by `{"singleplayer": {"world": "evidence", "create": {"flat": true, "creative": true}}}` and drop
`--server`. The world persists in the game directory, so both runs see the same blocks; end the scene with
`{"disconnect": {}}` so the next run opens it again from disk. The same scene run on a fresh world and again on
the reopened one gives byte-identical inventory, tooltip and HUD crops. For an online-mode server use its name
(`--server staging`, real account, see above); a server restart between the two runs disconnects the client, the
scene's `connect` step joins again.

Checks before publishing: read the PNGs, confirm both runs captured the same names and sizes (`manifest.json`),
and that `same` / `changed` matches what the change should do.

## Worked example: a new feature

A new menu, command or item has no "before": the target branch shows nothing to compare. Record only the PR build,
with one capture per perspective or state, named for what it shows, in the order a reviewer should read them:

```sh
# scenes/warps-new.json: connect, open the menu, shot "menu"; hover an entry, shot "entry-hover";
# click it, shot "confirm-dialog"; confirm, shot "chat-result"
agent-lens mc scene run scenes/warps-new.json --out evidence/new --server dev
agent-lens pr evidence --repo owner/name --pr 42 --new evidence/new
#   | | Neu |
#   |---|---|
#   | `menu` | ![Neu: menu](<url>) |
#   | `entry-hover` | ...
```

The rows keep the scene's capture order. Shots from separate commands go in as several `--new <file>` in the
order wanted. A rerun after a rework replaces the rows of the same names and adds new ones. Two identical shots
are refused: a state the scene meant to change did not change. A pull request that also changes something
existing gets its Vorher/Nachher table from a separate `pr evidence --before ... --after ...` run.

## Pull request upload and config

`agent-lens pr` (OneDev, GitHub, Forgejo/Gitea): [forges.md](forges.md). Config file and environment variables:
[config.md](config.md).

## Troubleshooting

| Symptom | Cause, fix |
|---|---|
| `no lens mod jar in .../mods` | run `mod/install.sh` from the repository (builds the mod, copies the jar to `~/.cache/agent-lens/game/mods/`) |
| `client exited, from the log: ...` | the JVM died while starting; the message carries the exception, mixin and error lines of the log (a mixin `InvalidInjectionException` means the lens jar does not fit the game version: rebuild with `mod/install.sh`). More: `agent-lens mc logs -n 100`, `agent-lens doctor` |
| `lens API at ... failed (ECONNREFUSED)` | the client went away between two calls (idle exit, crash); repeat the command, it starts again |
| `runs with session "offline", this needs "microsoft"` | repeat with `--restart`; the current world or connection is lost |
| `refused: "<host>" is neither a configured name nor host:port` | use a name from `servers`; add the server with its port to the config if it is a test target |
| `refused: <name> (pid N) is running and uses the same account` | a program from `account.conflicts` is online: stop it, then repeat |
| `no Java 25 or newer for the client: found ...` | install a JDK 25 or set `java` in the config to its `bin/java` |
| `cached Microsoft login ... cannot be refreshed` | ask the user to run `agent-lens mc login` |
| `the login cache holds account "X", expected "Y"` | wrong account in the cache; do not continue, ask the user |
| capture error naming other regions | the screen or tooltip is not there yet: add a `wait`, check `agent-lens mc regions` |
| distant terrain missing in a world shot | a world shot waits for the chunks; `CHUNKS MISSING` / `stalled=true`: the server sent no more within 5 s (a fixed camera far from the player, chunks outside the server's view distance). A landscape cut off by fog: `settings --render-distance max`, and check `effectiveRenderDistance` for the server's limit |
| shots differ although nothing changed | see "Reproducible shots" in [api.md](api.md): chat lines in a `--chat true` shot, particles, a chest lid, world state left by the previous run. Otherwise freeze time (`settings --time freeze`), fix the camera, raise `settleFrames` |
| glyphs render as boxes | the server sends no resource pack: `agent-lens mc resourcepack <path>` or `servers.<name>.resourcePack` |
| a tooltip or screen is cut off at the frame edge | `--gui-scale` too large for the window: `settings --window-w 1600 --window-h 1200`, or a smaller scale |
| `Failed to log in: Status: 429` after three retries | session server rate limit; wait a minute and repeat `connect` |
| a command hangs | `agent-lens mc status` in a second shell, `--http-timeout <s>`, or `agent-lens mc stop` |
| `warn gpu` in `agent-lens doctor` | no accessible `/dev/dri/renderD*` (in a container: pass the device in); without one the client needs software GL |
