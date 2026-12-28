# Voidless MCP server

[![voidless-03/voidless-mcp MCP server](https://glama.ai/mcp/servers/voidless-03/voidless-mcp/badges/score.svg)](https://glama.ai/mcp/servers/voidless-03/voidless-mcp)

Generate game assets from any MCP client (claude.ai, ChatGPT, Claude Desktop, Claude Code, Cursor, VS Code, Windsurf and others): sprites, animations, tilesets, sound effects, music, video and 3D models, saved straight to your [Voidless](https://voidless.dev) library and shown right in the chat.

Two ways to connect: the **hosted connector** (paste a URL, sign in, nothing to install; recommended) or this **npm package** (runs locally with an API key). Setup guide: [voidless.dev/mcp](https://voidless.dev/mcp).

## Requirements

- For the hosted connector: a free Voidless account is enough
- For the npm package: Node.js 18 or newer and your own API key (starts with `void_`), created at [voidless.dev/account](https://voidless.dev/account). API keys are a **Voidless+** perk

Every generation spends credits from your Voidless account, at the same prices as the website, and your plan's rules apply as they do there. Tool descriptions list the cost tiers where they differ. The free game-dev tools (below) cost no credits.

## Setup

### Hosted connector (no install)

Connector URL:

```
https://mcp.voidless.dev/mcp
```

- **Claude** (claude.ai and the Claude apps): **Settings → Connectors → Add custom connector**, name it Voidless and paste the URL.
- **ChatGPT** (web, paid plans): **Settings → Apps & Connectors → Advanced settings**, turn on **Developer mode**, then **Create**, paste the URL and choose **OAuth**.
- **Claude Code**: `claude mcp add --transport http voidless https://mcp.voidless.dev/mcp`, then `/mcp` to sign in.
- **Cursor** and any other MCP client that takes a remote server URL work the same way.

You'll be asked to sign in to Voidless and click **Allow**; no API key to copy. Results show inline in
hosts that support MCP Apps: images, every facing of a rotation, animations playing, and audio and video
players. To disconnect, revoke the "… connector" key under API keys on [voidless.dev/account](https://voidless.dev/account).

### Local server (npx)

For clients that run a local server, or to work with image files on your own disk. Needs your own API key (Voidless+).

Claude Desktop / Cursor / any client with a JSON config:

```json
{
  "mcpServers": {
    "voidless": {
      "command": "npx",
      "args": ["-y", "voidless-mcp"],
      "env": { "VOIDLESS_API_KEY": "void_..." }
    }
  }
}
```

Claude Code:

```sh
claude mcp add voidless -e VOIDLESS_API_KEY=void_... -- npx -y voidless-mcp
```

### Claude Code plugin

The hosted connector plus skills for character sets, tilesets and Godot import
([source](https://github.com/voidless-03/voidless-mcp)):

```
/plugin marketplace add voidless-03/voidless-mcp
/plugin install voidless@voidless
```

Or just the hosted connector, no key: `claude mcp add --transport http voidless https://mcp.voidless.dev/mcp`

### Tool profiles

To keep your agent's tool list compact and focused on one workflow, pass `?profile=<name>` on `/mcp` or `/free` (or send header `X-Voidless-Profile: <name>`), or pass `--profile <name>` / `VOIDLESS_MCP_PROFILE=<name>` to the local stdio server. Excluded tools are not registered on that connection and cannot be called. Omitting the profile (or passing `all` / `full`) keeps every tool enabled.

Example hosted URL:

```
https://mcp.voidless.dev/mcp?profile=pixel
```

| Profile | Tools | Focus |
| --- | :---: | --- |
| `all` (default) | 60 (39 studio + 21 free) | Full Voidless studio + free tools |
| `core` | 12 | Library, balance, Monarch options, image/edit/animate, SFX, music, 3D |
| `pixel` | 14 | 2D pixel sprites, edits, pixelate, cleanup, animate, rotate, slice/pack, palette swap |
| `godot` | 13–14 | Library, image/animate/rotate, 3D gen/rig/animate (plus `render_3d_sprites` when enabled), pack, Godot `.tres` export |
| `3d` | 11–12 | 3D generation, upload, rig, animate, presets, stylized 3D, sprite stacks (plus `render_3d_sprites` when enabled) |
| `audio` | 7 | Library, balance, AI SFX/music, free procedural SFX/music |

Unknown profile names return HTTP `400` (`invalid_profile`) with `valid_profiles` (or exit non-zero on stdio).

## Tools

**Your library** (free, read-only)

| Tool | What it does |
| --- | --- |
| `get_account_balance` | Your remaining credits, plan tier, and optional team pool summary (free, read-only) |
| `list_assets` | Your assets, newest first, filterable by type or tag |
| `get_asset` | One asset with every frame: animations, 8-way rotations, edits and parts, with the ids and image keys the other tools take |
| `check_generation` | The result of a long generation (animation sets, video, 3D) that was still running when its tool returned. Free |
| `get_animation_presets` | The animation-set presets and the current price of an animation set |
| `list_styles` | Your saved styles (from style images you generated with), with the ids `generate_image`'s `styleId` takes |

**Tagging** (free)

| Tool | What it does |
| --- | --- |
| `tag_asset` | Add, remove or replace an asset's tags |
| `tag_frame` | Add, remove or replace the tags on one animation, edit or part |

**Images**

| Tool | What it does |
| --- | --- |
| `generate_image` | Sprite, character, portrait, prop, tileset, UI piece or artwork in a chosen model, style, palette, size and perspective; artwork can be 16:9 for backdrops. Always drawn in one of Voidless's style presets: with no `style`, one the prompt names ("a watercolour frost mage") is used, else pixel art below 512 and cartoon above; the result says which. Model `free` is Voidless Monarch (free): procedural pixel art drawn by code for 0 credits (see below) |
| `edit_image` | Change an image with an instruction; the edit is added as a new frame. Optional `model`: the edit models the app offers, same price |
| `make_normal_map` | A normal map for an image, an edit or every frame of an animation, for 2D lights in a game engine; free |
| `make_glow_map` | The light an edit added (lit windows, a night version's lamps) on its own, for an additive glow layer; free |
| `rotate_sprite` | An 8-way set (front, back, sides, diagonals) in one pass (20 credits) |
| `extract_parts` | Cut a sheet of items into one new generated asset per item (default), at its own proportions, framed like a generated sprite, ready for rotate/animate/resize; or with `save_as: "frames"` split a character into body parts for rigging (layer frames) |
| `generate_asset_set` | A whole matching art set in one camera view (platformer, top-down, overhead, isometric…): characters, props and tiles drawn on 2048 px sheets, cut into one asset per item, each tagged with its view and facing so the rotate and animation tools use the right angle. 20 credits a sheet + 10 a cut; `estimate_only` shows the plan and price first |
| `add_to_asset_set` | Add items to a set in the same view, style and palette, or redraw just the pieces that failed their view check (`redraw_failed`). Same price |
| `upload_image` | Add an image you already have to your library, from a public `url` or as base64 |
| `pixelate_image` | Convert any image to pixel art (32 to 1024 px), from a library image key, a link or base64 |
| `clean_up_sprite` | Make a sprite or a 1-5 s animation from anywhere game-ready: background removed, pixel art on a real grid, stray pixels fixed; videos come back as 16 frames |
| `resize_sprite` | Re-pixel a sprite generated in Voidless at any pixel size (32, 48, 64, 96, 128, 192, 256, 384 px), or make a pixel version of an HD image generated in Voidless, with its rotations and animations, as a new asset; free |
| `match_palette` | Put 1-12 sprites generated in Voidless on one shared palette (ramps built from them, your hex list, or one sprite's colours), one new asset each; free |

**Animation**

| Tool | What it does |
| --- | --- |
| `animate_sprite` | One 16-frame clip from a description of the motion. Big moves on a character that fills its frame get room (`room`: `auto`, `on`, `off`) |
| `generate_animation_set` | Several clips in one job, one size across facings: 15 credits a clip, 25 for a 1024 HD image, 30 for a looping walk/run on one (`get_animation_presets` gives the current price, and the plan states the total before anything is charged): a preset (platformer, top-down walk/run/dash/attack/idle) on one or more sprites, one directional clip per facing of an 8-way set (the left side mirrored from the right for free; `autoFlip` mirrors any right-only clips after the run), or your own list of actions. Loops end on their first frame. `room` (`auto`, `on`, `off`) is decided once per sprite, so it stays one size in every clip |
| `get_image_data` | An image, or an animation as one sprite strip, as a small data URI to paste into HTML (for sandboxes such as Claude's HTML artifacts that cannot load outside images), with a CSS snippet to play it |
| `flip_left_side` | Mirror the right-side animations into the left side (walk-right -> walk-left), free |
| `reprocess_animation` | Re-cut an animation set's clips from the videos Voidless kept, with the current pipeline (cut-out, seamless loop, one size across facings); replaces those frames in place and keeps the old images to restore. Free |

**Sound, video and 3D**

| Tool | What it does |
| --- | --- |
| `generate_sfx` / `generate_music` | Sound effect, or a music track with length, tempo and key |
| `generate_video` / `extend_video` | Short clip (16:9 or 9:16) from a prompt and reference images, or continue one with its own references |
| `generate_3d_model` / `rig_3d_model` / `animate_3d_model` | 3D model from a prompt or from one of your images (`image_id`), rig it, animate it (each animation's id is listed by `get_asset`) |
| `upload_3d_model` | Add a GLB you already have (Meshy, Tripo, Rodin, Blender...) to your library as a 3D model, from a public `url` or as base64, so it can be rigged and animated; free |

Turning a 3D move into 2D sprites is done in the app for now (the image editor's 3D view, Render): the MCP's `render_3d_sprites` is hidden.

**Free game-dev tools (21 tools, no credits)**

The same tools as [voidless.dev/tools](https://voidless.dev/tools), for any image, not just your library. Inputs are image URLs (a `cdn.voidless.dev` link from `get_asset` or a saved result works), image keys from your library (`assets/…png`, as `get_asset` lists them), or base64/data URIs, PNG or GIF, up to 2048x2048, 256 frames and 32 MB per call. Results come back in the chat: images as PNG/GIF, the `.tres` and atlas `.json` as text.

Results can also be saved to your library (free, private, counts toward your storage), which gives them an asset id and `cdn.voidless.dev` URLs to pass to the next tool instead of base64 (for example `generate_vfx` → `palette_swap` → `add_outline` → `animate_sprite`). `generate_vfx` saves its effect by default (with its recipe, so it can be rendered again; `save: false` skips it); `palette_swap`, `add_outline`, `sprite_death`, `day_night_palettes`, `liquid_tiles`, `parallax_background`, `wind_sway`, `secondary_motion`, `rotate_pixel_art`, `extract_palette`, `reduce_colors`, `downscale_pixel_art`, `pack_sprite_sheet`, `slice_sprite_sheet`, `make_gif`, `make_sprite_stack` and `generate_stylized_3d` save only when you pass `save: true` (model `free` of `generate_image`: `free.save`). They run on Voidless's server: the hosted connector serves them, and the npm package forwards them there with your key (so they need a connection).

| Tool | What it does |
| --- | --- |
| `slice_sprite_sheet` | Cut a sheet into frames by columns/rows or cell size, or auto-detect the grid; optional trim, empty cells skipped |
| `pack_sprite_sheet` | Pack frames into one sheet plus a frames-hash atlas JSON (Phaser, PixiJS); padding, grid columns, power-of-two |
| `export_godot_spriteframes` | A Godot 4 SpriteFrames `.tres` and the sheet PNG it references, from frames or a sheet, with named animations (fps, loop) |
| `make_gif` | Frames or a sheet to an animated GIF: fps, loop, nearest-neighbour scale, transparency kept |
| `palette_swap` | Swap colours (exact from→to pairs, or nearest), or quantize to a preset/custom palette with dithering; lists an image's colours |
| `add_outline` | Outline a transparent sprite: colour, thickness, outside or inside, 4- or 8-connected |
| `sprite_death` | A death or despawn animation from any sprite: dissolve, burn, burst, disintegrate or blink, in the sprite's own colours; GIF plus sheet |
| `day_night_palettes` | A sprite, tile or scene at dawn, day, dusk and night, each colour mapped to one new colour (palette swap JSON), plus an optional day-cycle GIF |
| `liquid_tiles` | A seamless, looping animated tile: ocean, river, pond, lava, acid or waterfall (with its foaming base); tile GIF, 4x4 GIF and sheet |
| `parallax_background` | A layered pixel-art side-scroller background from a preset (sky, mountains, city, trees…): every layer tiles, one PNG per layer, the composed image, Godot speeds, optional scrolling GIF |
| `wind_sway` | A tree, bush or grass sprite swaying in the wind as a seamless loop, in its own colours; optional one-shot leaf storm; GIF plus sheet |
| `secondary_motion` | A sprite's cape, hair or tail (given as its colours) sways in a looping breeze, or trails a walk cycle's movement; GIF plus sheet |
| `rotate_pixel_art` | Rotate a sprite by any angle the RotSprite way (Scale2x x3, rotate, scale back), keeping hard pixels and only its own colours; or a sweep of N directions as a GIF plus sheet |
| `extract_palette` | An image's palette: exact colours with pixel counts (or reduced in OKLab to a cap), sorted by hue, luminance or use; swatch PNG plus .gpl, .hex, JSON and .ase (base64) |
| `reduce_colors` | Reduce an image to 2-64 colours (OKLab k-means or median cut), optional ordered or Floyd-Steinberg dithering, transparency kept; before/after colour counts |
| `downscale_pixel_art` | Downscale big or AI art to a target size without mush: k-centroid (k-means per cell), dominant colour or nearest; by width or factor, optional colour limit |
| `make_sprite_stack` | Any four-view picture to a sprite stack and a 3D voxel model, free (a picture only: nothing is generated). The sheet holds TOP (front pointing down), SIDE (front pointing left), FRONT and BACK views on a flat or transparent background, in a 1x4 row or a 2x2 grid; the views are matched by proportion and carved into a visual hull (after [danielwh2/sprite-stacking](https://github.com/danielwh2/sprite-stacking), MIT), with `round` for pots and towers, `side_nose`, `order` and `slices`. Returns a turntable GIF, the preview, the slice strip, the 8-direction sheet, the stack JSON, a Godot 4 script and the GLB, plus warnings (1 px thin parts, background enclosed in a view, views whose sizes disagree); `image` or `asset_id`, up to 2048 px a side |
| `generate_stylized_3d` | Voidless Monarch Stylized 3D: instant deterministic PBR + baked AO, base-free (`ground_y = 0`) GLB models on CPU, 0 credits. Rigged characters (25-bone Voidless Auto-Rigger / Mixamo-compatible skeleton incl. wrists/hands + 4 CC0 mocap clips: `idle`, `walk`, `run`, `attack`; clean and unarmed so props attach to `LeftHand`/`RightHand` in Godot, Unity, or Blender), rigged quadruped animals (25 bones + 4 CC0 clips, 12 species), plus PBR props, nature, buildings, and vehicles (`car`, `pickup_truck`, `supply_airship`, `greatsword`, `medieval_house`, `pagoda`, `oak_tree`, `cherry_tree`, and more). Returns the GLB and a PNG preview; `save: true` stores the GLB in your Voidless 3D library |
| `generate_vfx` | A pixel-art visual effect (explosion, slash, sparkle, magic burst…) drawn by code from a prompt or a recipe a previous call returned: sheet PNG, GIF, atlas and Aseprite JSON, a Godot SpriteFrames `.tres` and the recipe to tweak it; saved to your library by default |
| `generate_sound` | Voidless Monarch procedural sound effects (114 kinds, 8-bit or high quality) as WAV, free |
| `compose_music` | Voidless Monarch procedural game music (10 styles, loops and stingers) as WAV and MIDI, free |

**Voidless Monarch (free): `generate_image` with model `free`** (no credits)

`generate_image` has one model that is not AI: `"model": "free"` is Voidless Monarch (free), Voidless's free generator, and draws pixel art by code on the hosted server, instantly and for 0 credits. It is never picked by default; ask for free or procedural pixel art. Which generator runs comes from `free.kind`, else from `type` and the prompt: type `character` is a character; type `object` is an item when the prompt names one, else scenery; otherwise a class or species in the prompt ("wolf with red sword") is a character, trees, plants and rocks are props, item words are items. Before that, a prompt about made things alone ("10 barrels and crates", "dungeon props", "tavern furniture") is props; words the items share (chest, torch, lantern) stay items unless `free.kind` is `props`. `dimension` sets a character's view (`2d` side view: platformer; `top down`: the 8-direction sprite) unless the prompt or `free.view` names one, and `size` is used when the generator has it: 16, 24, 32, 48 or 64 is the level of detail of every 2D kind (the art drawn at that size, more detail the bigger, never scaled up; 16 and 24 are model `free` only). The optional `free` object holds the rest: `kind`, `seed`, `count`, `types`, `element`, `rarity`, `biome`, `theme`, `lit`, `open`, `species`, `view`, `animations`, `directions`, `style`, `outline`, `heldColor`, `size`, `scale`, `save`, and a character's parts by name.

| `free.kind` | What it draws |
| --- | --- |
| `items` | Procedural pixel-art RPG item icons from a seed: 124 types (weapons, firearms, armour, tools, materials, treasure, gear, magic and sci-fi items, potions, food and more, or mixed loot), each named, shapes that change with the seed, rarity trims and an optional element (fire, ice, poison, holy, shadow, lightning, arcane, nature, blood) or a plain `color` ("red sword"); `style` picks the look (shaded, flat, handheld, 8bit, soft, dark, bold) and `outline` sets the line round it, whatever the style (`colored`, the default: each material's own darker shade; `none`, `black`, `white` or a hex colour like `#402010`); set it all from a short `prompt` like "flat cursed bone dagger, no outline"; sheet plus JSON atlas |
| `character` | Procedural pixel-art RPG character in 8 directions (32x48, down to down-left, the left views mirrored): layered body (build, height, 12 skin and fur tones, ears; species incl. wolf, cat, lizard and demon beastfolk), eyes, hair, facial hair, top, legs, shoes, cape, headwear, face details and gear (belt, scarf, pauldrons, bracers, satchel, trims, feathers) and a sword, axe, staff, bow or shield with an element glow and its own `heldColor` (steel, gold, red, blue, green, purple, black, white, bone, wood or a hex: "wolf with red sword"), from 10 archetypes (knight, wizard, rogue...) or a short `prompt` like "dwarf knight with a red beard"; `style` picks the look (shaded, flat, handheld, 8bit, soft, dark, bold) and `outline` sets the line round it, whatever the style (`colored`, the default: each material's own darker shade; `none`, `black`, `white` or a hex colour like `#402010`); sheet, turntable GIF, a PNG per direction, JSON atlas and a Godot SpriteFrames `.tres`. `animations: ["idle", "walk"]` adds drawn animations in all 8 directions (idle 4 frames at 6 fps, walk 6 at 10, `fps` to change): one sheet with a row per direction per animation, a GIF per animation on a compass grid, the atlas and a `.tres` with `idle_down`, `walk_down_right`... Also `run` (6 frames at 12 fps), `jump` (6 pose frames, played once) and `attack`, `hurt` and `death` (played once), in every view. `species` human, elf, dwarf, goblin, orc, skeleton or zombie, each with its own proportions, posture and head. `view` picks the body: `topdown` (default, posed on a skeleton, 32x48, 8 directions), `platformer` (the same shaded character from the side, right and left, in a square cell with room for a real jump, a swinging attack and a fall: `size` 48 for the compact body in a 64 px cell, 64 for the long-legged one in 72 px) or `tall` (longer legs, 32x56, 8 directions); a prompt like "platformer knight", "side view goblin with a torch" or "orc axe" sets it too |
| `props` | Procedural pixel-art props and world objects from a seed, everything that is not an item or a character: 244 types. 176 made things in 15 groups (containers, furniture, village, dungeon, castle, graveyard, light and magic, farm, camp, mine, beach and dock, roads and town, shop and tavern, snow, sci-fi: from barrels, beds and wells to windmills, cannons, minecarts, boats, lighthouses, consoles and turrets) and 68 trees, plants, crops, rocks and water features (a kind of their own, `nature`, until Nov 14 2026); trees and tall props on a taller cell. The made things are recoloured for a `theme` (village, dungeon, royal, haunted, desert, snow, scifi), the wild ones for a `biome` (forest, autumn, winter with snow, desert, swamp, tropical). `color` paints the thing itself ("red door", yellow leaves), `trunk_color` and `fruit_color` a tree's trunk and fruit; `material` makes it of wood, stone, marble, sandstone, obsidian, iron, steel, bronze, gold, silver, bone, crystal, ice or cloth ("golden throne"); `state` is broken, mossy, overgrown, snowy, burning or burnt; `growth` is sapling, small, large or giant; `lit` and `open` set fires, lamps, lids and doors (else the seed decides); `category` asks for a whole group or `nature` (a mix for the biome); the same seven `style`s and `outline`s; or a short `prompt` like "10 barrels and crates", "broken stone pillar", "giant oak" or "haunted graveyard props"; sheet plus JSON atlas |
| `animals` | Four-legged animals from a mouse to a dragon (`species`, `coat`, `pattern`, `markings`, `body_size`, `age`, `build`, `mane`, `horns`, tack and `armor`), drawn to one true scale with the characters, with directions and animations (still, idle, walk, run, attack, hurt, death; no jump) |
| `creatures` | Every other enemy and living thing: slimes, bats, birds, insects, snakes, crawlers, fish, plant monsters, constructs, elementals and bosses (`species`, `color`, `pattern`, `body_size` from tiny to boss, `eyes`, `mood`, `spikes`, `horns`, `wings`, `shell`, `armor`, `crown`), with directions and still, idle, move, attack, hurt and death |
| `tiles` | A tileset: top-down terrain, floors, liquids and walls with an autotile set (`layout` full, autotile, blob47, variations or single), or a side-view platformer ground set with its level pieces; `terrain`, `under`, `theme` (the biome or setting), `edge`, `wear`, `detail`, `animated`; also what type `tileset` draws |
| `effects` | Animated strips: projectiles, impacts and explosions, fire, smoke, weather and status marks (`type`, `element`, `color`, `size` 16 to 96, `frames` 4 to 16, `speed`, `loop`, `direction`, `intensity`, `look`, `trail`) |
| `ui` | HUD parts, panels, buttons, bars, slots, cursors and key or gamepad prompts, one part or a whole kit (`type`, `set`, `theme` wood/stone/metal/paper/glass/scifi/cute/dark, `color`, `accent_color`, `state`, `fill`, `size`, `width`, `height`, `glyph`) |
| `buildings` | Large structures: houses, shops, farm buildings, churches, castles and towers, fantasy places, lighthouses, big tents, modern and sci-fi buildings, bridges and gates (`types`, `theme`, wall, roof and trim colours and materials, `floors`, `condition`, `door`, `windows`, `sign`, `chimney`, `lit`, `open`, `view` topdown or side, `size` 64 to 192) |
| `vehicles` | Carts, cars, trucks, a tank, trains, boats and ships, planes, a helicopter, spaceships and a flying carpet (`type`, `color`, `material`, `condition`, `marking`, `cargo`, `lights`, `view` topdown, side or top, `dirs` 8, 4 or 1, `size` 32 to 128), with idle, move and destroyed animations |
| `backgrounds` | A layered parallax background that scrolls: day, sunset, night, dusk forest, snowy mountains, alien world or desert, one tiling PNG per layer plus the composed image |
| `planets` | A rotating planet, gas giant, star or asteroid, with rings and clouds, as an animated strip |
| `liquids` | A seamless looping animated water, lava, acid or waterfall tile |
| `props3d` | Voidless Monarch 3D (`free.mode` `3d`, or say "3D", "stacked" or "voxel" in the prompt) objects: furniture (table, chair, bench, bed, bookshelf, cabinet, throne), props (crate, chest, barrel, signpost, fence, lamp post, campfire, brazier, anvil, cauldron, vase, statue, gravestone, well, fountain, pillar, haystack, target, mailbox) and nature (tree, pine, palm, dead tree, bush, flower, mushroom, rock, crystal, log, cactus, grass, pumpkin) as a GLB and a sprite stack (a turntable GIF of the stack first, then the slice strip, an 8, 16 or 32-direction sheet, its JSON and a Godot script); `object`, `variant` (its shape: a willow tree, a round table…), `color`, `color2`, `roof_color`, `wood`, `metal`, `leaves`, `size` (small, medium, large), `directions`, `squash`, `step`. A thing not made yet gets the closest, and the reply says so ("No harp yet — made a lute.") |
| `items3d` | Voidless Monarch 3D items: weapons (sword, dagger, axe, hammer, mace, spear, bow, crossbow, staff, wand, shield, scythe), guns (pistol, revolver, rifle, shotgun, blaster, cannon, rocket launcher), wearables (hat: wizard, witch, top hat, cap, cowboy, beanie, straw, tricorn, fedora, beret, party, chef; crown, helmet, armour, boots, gloves, ring, amulet), tools and gear (pickaxe, shovel, hoe, fishing rod, torch, lantern, candle, key, book, scroll, potion, bag, bucket, hourglass, bomb, lute, drum, horn), treasure (coin, gem, ingot, goblet, trophy, orb) and food; `object`, `variant`, `material` (iron, steel, gold, silver, bronze, copper, wood, stone, bone, crystal, obsidian, leather, cloth, glass), `color`, `color2`, `size`, `directions`, `squash`, `step` |
| `buildings3d` | Voidless Monarch 3D buildings: house (cottage, two-story, log cabin), shop, tavern, tower (round, square, wizard, watchtower, clock), castle, windmill, tent, hut, barn, church, lighthouse, bridge, wall, gate; `object`, `variant`, `material` (plaster, wood, log, stone, brick, sandstone), `color` (walls), `color2` (trim), `roof_color`, `leaves` (snowy), `size`, `directions`, `squash`, `step` |
| `vehicles3d` | Voidless Monarch 3D vehicles: car (sedan, taxi, police, jeep), sports car, pickup, van, truck, bus, tank, bicycle, motorbike, train, wagon (cart, covered wagon, coach, minecart, wheelbarrow), plane, helicopter, boat, ship (pirate, viking, steam), spaceship (rocket, starfighter, UFO, shuttle), tractor; `object`, `variant`, `color`, `color2`, `size`, `directions`, `squash`, `step` |
| `character3d` | Voidless Monarch 3D characters: a voxel humanoid (39 classes: knight, wizard, witch, rogue, archer, warrior, samurai, pirate, king, villager, farmer, blacksmith, cowboy, astronaut, elf, dwarf, goblin, orc, troll, vampire, demon, golem, robot, skeleton, zombie…) on a skeleton, as a skinned GLB with idle, walk, run and attack baked in, and as sprite stacks (the rest pose's strip and sheet, and per clip a strip per frame and an 8-direction animated sheet); `archetype`, `skin`, `hair`, `hairColor`, `headwear`, `headwearColor`, `top`, `topColor`, `legsColor`, `cape`, `capeColor`, `held`, `offhand`, `build`, `beard`, `ears`, `clips` |
| `animals3d` | Voidless Monarch 3D animals: one of 54 four-legged voxel animals (dogs and cats to a lion, an elephant, a crocodile, a frog, a unicorn, a dragon) on a skeleton (body, neck, head, tail, four legs), as a skinned GLB with idle, walk and run baked in (a hopper's hop, a winged one's fly), and as sprite stacks per frame with 8-direction sheets; `species`, `group`, `color`, `color2`, `pattern`, `saddle`, `armor`, `wings`, `mane`, `horns`, `size`, `clips`; one not made yet gets the closest ("No kangaroo yet — made a rabbit.") |
| `creatures3d` | Voidless Monarch 3D creatures: a rigged voxel bird (chicken, duck, crow, owl, parrot, eagle, seagull, penguin, flamingo, peacock, phoenix…), a bat, fish and sharks, snakes, worms and eels, spiders, crabs and scorpions, slimes, a ghost, a flying eye or a mimic, as a skinned GLB with its own clips (fly, glide, swim, slither, crawl, bounce, float…) and sprite stacks per frame with 8-direction sheets; `species`, `group`, `color`, `color2`, `pattern`, `size` (small to giant), `clips`; one not made yet gets the closest ("No platypus yet — made a duck.") |

Every sprite (a character, animal, creature, vehicle, or one item, prop or building, an effect) comes out on a 128x128 canvas (256 or 512 for what does not fit), never scaled up, at one true scale with the 51 px character (about 28 px a metre); tiles, backgrounds, planets, liquids, UI parts and packed sheets keep their own sizes. `style` (shaded, flat, handheld, 8bit, soft, dark, bold, 16bit, 1bit, pico8, nes, hibit, or custom with your `palette` of 2-64 hex colours) and `outline` work on every kind.

Example: `{ "prompt": "wolf with red sword", "model": "free", "type": "character", "dimension": "top down", "free": { "animations": ["idle", "walk"] } }`.

Generation tools create new content in your library; none deletes existing assets. `reprocess_animation` replaces an animation's frames in place, keeping the old images so they can be restored. Each tool's description lists its credit cost.

## Example prompts

- "Make a 64px pixel-art knight, side view, turn it into an 8-way set and give it a top-down walk in every direction."
- "Mirror my knight's right-facing animations into the left side."
- "Generate a top-down grass and dirt tileset in a gameboy palette."
- "Give me a coin pickup sound effect and a short chiptune loop for the title screen."
- "Create a low-poly treasure chest 3D model, rig it and animate it opening."
- "Generate a free Stylized 3D cyberpunk goblin with baked animations, or a red car grounded at zero."
- "Carve this four-view car sheet into a sprite stack and give me the Godot script."
- "Slice this sheet into frames, make a 2x GIF of it, and give me a Godot SpriteFrames with idle (frames 0-3) and walk (4-9)."

## Privacy Policy

This server sends your prompts, any images you pass in, and your API key to the Voidless API (api.voidless.dev) to run generations; results are stored in your Voidless account. The free tools send their inputs to mcp.voidless.dev, which processes them in memory and stores nothing unless a result is saved to your library (`generate_vfx` by default, the others with `save: true`), where it is kept like any other asset of yours; each call is logged against your account (tool, time taken, success, result size) for usage statistics. It collects nothing else and keeps no local data. See the [Voidless Privacy Policy](https://voidless.dev/privacy-policy) for how Voidless collects, uses, stores, shares and retains data, and the [Terms of Service](https://voidless.dev/terms-of-service).

## Support

contact@voidless.dev · API docs: [voidless.dev/api-docs](https://voidless.dev/api-docs)
