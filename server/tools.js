/**
 * Voidless MCP tools, shared by the local server (index.js, stdio, VOIDLESS_API_KEY) and the hosted
 * connector (http.js, mcp.voidless.dev, signed in with OAuth). createVoidlessServer(apiKey) builds
 * one MCP server acting as the owner of that void_ key.
 *
 * Exposes the Voidless API as MCP tools so any MCP client (Claude, Cursor, …) can find and tag a
 * user's assets and generate new ones: sprites, edits, 8-way rotations, single animations, whole
 * animation sets from presets (left side mirrored from the right), sound, music, video and rigged
 * 3D models.
 *
 * Request shapes follow the Strapi controllers in strapi/src/api/generate/controllers. Several
 * fields there are tested with `!== ""`, so an omitted field is NOT the same as an empty one:
 * referenceImage/styleImage/end_frame are always sent, empty when unused.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pngjs from "pngjs";
const { PNG } = pngjs;
import { z } from "zod";
import { readFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Agent, setGlobalDispatcher } from "undici";

/**
 * generate_image's style image as the API takes it. A key or URL goes as `styleFile` (the server checks
 * it is on one of the caller's assets and loads it at full size) and `styleImage` is sent empty, as the
 * API's `!== ""` checks expect; base64 stays in `styleImage`.
 */
export function styleRef(styleImage, styleAssetId) {
  const s = typeof styleImage === "string" ? styleImage.trim() : "";
  const named = /^https?:\/\//i.test(s) || /^assets\//.test(s);
  const out = { styleImage: named ? "" : s };
  if (named) out.styleFile = s;
  if (Number.isInteger(styleAssetId)) out.styleAssetId = styleAssetId;
  return out;
}

// Node's fetch gives up after 5 minutes without response headers. Generation calls answer only
// when the job is done, and an 8-direction animation set can run longer, so wait as long as the
// server does.
setGlobalDispatcher(new Agent({ headersTimeout: 0, bodyTimeout: 0, connectTimeout: 30_000 }));

/** The longest generate_image prompt: 1000 for an asset sheet (artwork at 2048 / "4k"), else 300. */
export function promptLimit(type, size) {
  return type === "artwork" && (size === 2048 || size === "4k" || size === 3840) ? 1000 : 300;
}

/**
 * generate_asset_set / add_to_asset_set's text: the estimate first, then what was made, each piece's
 * tags (what rotate_sprite and the animation tools read) and its view check, and the redraw offer.
 * `appUrl` links the assets.
 */
export function assetSetText(data, appUrl = "https://voidless.dev") {
  const d = data || {};
  const est = d.estimate || {};
  const lines = [];
  const priceLine = `Estimate: ${est.credits} credits = ${est.sheets} sheet(s) x ${est.sheetPrice} + ${est.cuts} cut(s) x ${est.cutPrice}.`;
  if (d.estimate_only) {
    lines.push(`Asset set plan (${d.view}${d.set_id ? `, adding to set ${d.set_id}` : ""}), nothing spent yet.`, priceLine);
    for (const s of d.sheets || []) lines.push(`  Sheet ${s.sheet}: ${s.kind}s, ${s.aspect} ${s.cols}x${s.rows}: ${s.items.join(", ")}`);
    lines.push("Call again without estimate_only to make it.");
    return lines.join("\n");
  }
  lines.push(`Asset set ${d.set_id} (${d.view}, style ${d.style}${d.style_words ? `, "${d.style_words}"` : ""}` +
    `${d.style_asset_id ? `, styled from asset ${d.style_asset_id}` : ""}).`);
  lines.push(priceLine + ` Charged: ${d.cost} credits.` + (typeof d.credits === "number" ? ` Credits left: ${d.credits}.` : ""));
  if (d.tags) {
    lines.push(`Pieces are tagged dimension "${d.tags.dimension}", characters facing "${d.tags.facing}"` +
      (d.tags.rotate !== d.tags.dimension ? ` (rotations drawn in the "${d.tags.rotate}" camera)` : "") + ".");
  }
  for (const s of d.sheets || []) lines.push(`Sheet #${s.asset_id} (${s.aspect}): ${s.items.join(", ")} · ${appUrl}/asset/${s.asset_id}`);
  const verdict = (p) => (p.ok === true ? `view OK (${p.check}${p.symmetry != null ? `, symmetry ${p.symmetry}` : ""})`
    : p.ok === false ? `VIEW CHECK FAILED: ${p.reason}` : p.check === "none" ? "view not judged" : `view not checked`);
  const world = (p) => (p.world_height ? ` · world height ${p.world_height}${p.world_height_source ? ` (${p.world_height_source})` : ""}` : "");
  for (const p of d.pieces || []) {
    lines.push(`#${p.asset_id} ${p.name} (${p.kind}${p.body ? `/${p.body}` : ""}, ${p.dimension}${p.facing ? `, facing ${p.facing}` : ""})` +
      `${p.mirrored ? " mirrored to face right" : ""}${world(p)} · ${verdict(p)} · ${appUrl}/asset/${p.asset_id}`);
  }
  if ((d.pieces || []).some((p) => p.world_height)) {
    lines.push(`World heights are in heights of ${d.reference && d.reference.name ? `"${d.reference.name}"` : "the reference character"} (= 1). ` +
      "Size pieces in a game from them (and from export_godot_spriteframes' scale data), not from their image size.");
  }
  if ((d.missing || []).length) lines.push(`Not cut out: ${d.missing.join(", ")}.`);
  for (const e of d.errors || []) lines.push(`Sheet ${e.sheet} ${e.step} failed (${e.items.join(", ")}): ${e.error}. Not charged.`);
  if (d.redraw) {
    lines.push(`To redraw ${d.redraw.items.join(", ")} in the same style (a small sheet for just those): ` +
      `add_to_asset_set {set_id: ${d.set_id}, redraw_failed: true}, ${d.redraw.credits} credits. Ask the user first.`);
  } else if ((d.pieces || []).length) {
    lines.push("Every piece is in the set's view: rotate_sprite / generate_animation_set use these tags as they are.");
  }
  return lines.join("\n");
}

/**
 * get_asset's world-scale lines (docs/features/world-scale.md): the asset's height in world units and
 * px per unit, and how to read the frames' sprite_scale. null when the asset has none yet.
 */
export function worldText(meta = {}, frames = []) {
  const scaled = (frames || []).filter((f) => Number(f.sprite_scale) > 0);
  if (!(meta.world_height > 0) && !scaled.length) return null;
  const bits = [];
  if (meta.world_height > 0) {
    bits.push(`World height: ${meta.world_height} units${meta.world_height_source ? ` (${meta.world_height_source}` +
      `${meta.world_ref && meta.world_ref.name ? `, against "${meta.world_ref.name}"` : ""})` : ""}` +
      (meta.px_per_unit > 0 ? ` · ${meta.px_per_unit} px per unit in the base image` : ""));
  }
  if (scaled.length) {
    const values = [...new Set(scaled.map((f) => f.sprite_scale))];
    bits.push(`Frames carry sprite_scale = the character's pixel scale in that frame against the base image ` +
      `(${values.length > 4 ? `${Math.min(...values)}-${Math.max(...values)}` : values.join(", ")} here): px per unit there = ` +
      `${meta.px_per_unit > 0 ? meta.px_per_unit : "px_per_unit"} x sprite_scale. For a game use export_godot_spriteframes ` +
      `with asset_id (it evens the clips out), not one scale for every clip.`);
  }
  return bits.join("\n");
}

/**
 * get_asset's line for a rigged 3D model: each animation as `id · name · preset`, the id being what
 * render_3d_sprites (animation) and animate_3d_model (from_animation) take.
 */
export function modelAnimationsText(animations) {
  const list = (Array.isArray(animations) ? animations : []).filter((a) => a && typeof a === "object");
  if (!list.length) return "Rigged: yes, no animations yet (animate_3d_model adds them).";
  return `Rigged: yes, ${list.length} animation${list.length === 1 ? "" : "s"} (id · name · preset):\n` +
    list.map((a) => `  - ${a.id} · ${a.name || "(unnamed)"} · ` +
      `${a.preset || (a.from_id ? `copied from model ${a.from_id}` : "described move")}`).join("\n");
}

const TILESET_GRIDS = {
  platformer: "a 3x3 sheet: the ground's top, middle and bottom rows with their left and right ends",
  wang: "a 4x5 sheet of 20 tiles: the four-corner (wang) set of two terrains, any arrangement tiles seamlessly",
  blob17: "a 5x5 sheet holding 17 pieces of one terrain on transparent (the top row is empty)",
};

/** A tileset's layout line ({ kind, tile } as the image API reports it), or null when it is not a tileset. */
export function tilesetText(tileset) {
  if (!tileset || typeof tileset !== "object" || !tileset.kind) return null;
  const grid = TILESET_GRIDS[tileset.kind];
  return `Tileset: ${tileset.kind}${grid ? `, ${grid}` : ""}${Number(tileset.tile) > 0 ? `; tiles are ${tileset.tile} px` : ""}. ` +
    "Slice it on that grid.";
}

// The pixel-art sizes, as everywhere else in Voidless (strapi helpers/pixel PIXEL_SIZES). 48, 96, 192
// and 384 sit between the classic 32/64/128/256.
export const PIXEL_SIZES = [32, 48, 64, 96, 128, 192, 256, 384];
// Voidless Monarch's levels of detail (Nov 24 2026, webui/.../pixel-fx/monarch-sizes.ts): model 'free' draws every 2D
// kind at one of these, more detail the bigger. 16 and 24 are Monarch's alone: the paid models start at 32.
export const MONARCH_SIZES = [16, 24, 32, 48, 64];
const MONARCH_ONLY_SIZES = MONARCH_SIZES.filter((s) => !PIXEL_SIZES.includes(s));
// The side-view platformer tileset's own size: a 3x3 sheet of 48 px tiles. generate_image only.
export const TILESET_SHEET_SIZE = 144;
const PIXEL_SIZE_TEXT = "32, 48, 64, 96, 128, 192, 256 or 384";

/**
 * The image models' palette option (Nov 25 2026): Monarch's 21 named palettes, the same ids and exact colours as
 * free.palette (webui pixel-fx/palettes.ts; test/palettes.test.js checks this list against it), then the moods, which
 * have no fixed colours. A few common spellings are taken too and sent as the id.
 */
export const NAMED_PALETTES = ["pico8", "gameboy", "nes", "endesga32", "endesga64", "sweetie16", "resurrect64", "aap64", "apollo",
  "pear36", "lospec500", "steamlords", "oil6", "twilight5", "islandjoy16", "fantasy24", "zughy32", "cga", "c64", "zxspectrum", "1bit"];
export const MOOD_PALETTES = ["black-and-white", "retro", "vibrant", "pastel", "neon", "earthy", "sepia", "sunset", "ice", "dungeon",
  "forest", "desert", "candy", "cyberpunk"];
export const PALETTE_SPELLINGS = {
  "game boy": "gameboy", "game-boy": "gameboy", "pico-8": "pico8", "endesga 32": "endesga32", "endesga-32": "endesga32",
  "endesga 64": "endesga64", "endesga-64": "endesga64", "sweetie 16": "sweetie16", "resurrect 64": "resurrect64", "aap-64": "aap64",
  "steam lords": "steamlords", "island joy 16": "islandjoy16", "fantasy 24": "fantasy24", "zughy 32": "zughy32",
  "commodore 64": "c64", "zx spectrum": "zxspectrum", "zx-spectrum": "zxspectrum", "1-bit": "1bit", "black and white": "black-and-white",
};
export const PALETTE_IDS = ["none", ...NAMED_PALETTES, ...MOOD_PALETTES];
/** The id a palette value means ("pico-8" -> "pico8"); ids and anything else as they are. */
export const paletteIdOf = (v) => PALETTE_SPELLINGS[String(v ?? "").toLowerCase()] ?? v;
/**
 * generate_image's referenceImage as model free's picture (Dec 1 2026): raw base64 gets the data: prefix its bytes say
 * (PNG, JPEG, WebP or GIF); an https URL or a data: URI is passed on as it is; anything else, or nothing, is null.
 */
function pictureOf(v) {
  const s = String(v || "").trim();
  if (!s) return null;
  if (/^(https:\/\/|data:image\/)/i.test(s)) return s;
  const b = s.replace(/\s+/g, "");
  const mime = b.startsWith("iVBORw0KGgo") ? "image/png" : b.startsWith("/9j/") ? "image/jpeg" : b.startsWith("UklGR") ? "image/webp" : b.startsWith("R0lGOD") ? "image/gif" : null;
  return mime && /^[A-Za-z0-9+/]+={0,2}$/.test(b) ? `data:${mime};base64,${b}` : null;
}

const paletteEnum = () => z.enum([...PALETTE_IDS, ...Object.keys(PALETTE_SPELLINGS)]);
const PALETTE_TEXT =
  "Named palettes (fixed colours, the same as Voidless Monarch's): pico8, gameboy, nes, endesga32, endesga64, sweetie16, " +
  "resurrect64, aap64, apollo, pear36, lospec500, steamlords, oil6, twilight5, islandjoy16, fantasy24, zughy32, cga, c64, " +
  "zxspectrum, 1bit (common spellings like 'pico-8', 'game boy', '1-bit' work too). Moods (no fixed colours): " +
  "black-and-white, retro, vibrant, pastel, neon, earthy, sepia, sunset, ice, dungeon, forest, desert, candy, cyberpunk.";

// generate_image's model "free" (owner, Nov 10 2026): procedural pixel art drawn by code on the hosted server
// (free/, not in this package), no credits and no model call. This is the loose shape of its options; the
// generator that runs checks each value and says which it takes.
export const FREE_KINDS = ["items", "character", "props", "animals", "tiles", "creatures", "effects", "ui", "buildings", "vehicles", "backgrounds", "planets", "liquids", "props3d", "character3d", "animals3d",
  // SproutZero 3D objects (Nov 20 2026).
  "items3d", "buildings3d", "vehicles3d",
  // SproutZero 3D creatures (Nov 20 2026).
  "creatures3d"];
export const freeOptions = z
  .object({
    kind: z.enum(FREE_KINDS).optional().describe("Generator kind (optional; inferred from prompt/type)"),
    mode: z.enum(["2d", "3d"]).optional().describe("'2d' pixel art (default) or '3d' voxel GLB + sprite stack"),
    save: z.boolean().optional().describe("Also save the result to the library (free, private)"),
  })
  .passthrough()
  .optional()
  .describe(
    "Only with model 'free' (Voidless Monarch, 0 credits). Every option is optional and read from the prompt; " +
      "pass extra Monarch keys (style, palette, view, animations, directions, size, morph, etc.) here. " +
      "Call get_monarch_options or read resource voidless://monarch/options for the full option reference."
  );

// Full Voidless Monarch (model 'free') options documentation — served on demand by get_monarch_options
// and resource voidless://monarch/options instead of inflating generate_image's tool schema (~17 KB) on
// every agent session.
const MONARCH_OPTIONS_DOCS = {
  "overview": "Only with model 'free': options of Voidless Monarch (free), the procedural generator. generate_image's `size` 16, 24, 32, 48 or 64 is the level of detail of every 2D kind (a sword at 64 is drawn with more detail than at 32, never scaled up); free.size is the same, and wins. Everything is optional and read from the prompt (plain words reach every option: \"a wizard with blue hat and green robe holding sword and square face\") when left out. A character also takes its parts by name (archetype, skin, hair, hairColor, top, topColor, legs, shoes, cape, headwear, held, offhand, fps...), items material, secondary_color, variant (a shape: kite, curved, flask, buckler, katana...), state (broken, rusty, enchanted, cursed, ancient, pristine, frozen, burning, glowing, poisoned, bloodied, mossy, cracked, gilded, wrapped, charred, wet), pattern (runes, stripes, studded, filigree...), inlay (a gem: ruby, sapphire...), quality (crude, fine, ornate, masterwork), fill (empty, half, full) and columns, props shadow and columns, an animal its species, coat, coat2, pattern, markings, body_size (small x0.75, normal its true size, large x1.33), age, build, mane, horns, saddle, bridle, pack, armor, collar and tack_color, a creature its species, color, color2, pattern, body_size (tiny x0.56, small x0.75, its own true size, large x1.33, huge x1.78, boss at least 100 px tall), eyes, eye_color, mood, spikes, horns, wings, shell, armor and crown, tiles their terrain (grass, dirt, sand, snow, cobble, water, lava, dungeon-wall, castle-brick...), under (the second terrain), top, layout (full, autotile, blob47, variations, single), edge, wear, detail, pieces, animated, frames and color2, an effect its type (fireball, explosion, slash, rain...), element, color, secondary_color, size (16 to 64, the level of detail; 96 too), magnitude, frames (4 to 16), speed, loop, direction (right, left, up... or all), intensity, look (chunky, soft) and trail, UI its type (button, health-bar, panel, dialog-box, inventory-slot, key...), set (a whole kit), theme (wood, stone, metal, paper, glass, scifi, cute, dark), color, accent_color, state (normal, hover, pressed, disabled, on, off), fill (empty to full), size (16 to 64, the level of detail; 8 and 12 too), width, height, corner, border, glyph (play, close, w, space...) and rarity., buildings types (cottage, blacksmith, church, castle, wizard-tower, lighthouse, skyscraper, stone-bridge...), theme (medieval, fantasy, desert, snow, asian, tropical, haunted, modern, scifi, postapoc), wall, wall_color, roof, roof_material, roof_color, trim_color, floors, width, condition (new, worn, ruined, burning, overgrown, snowy), door, windows, sign, chimney, extra, lit, open, view (topdown or side), size (64 to 192: a step of a third from 96 around its true size) and count, a vehicle its type (cart, car, pickup, truck, tank, train-engine, rowboat, galleon, pirate-ship, plane, helicopter, space-fighter, flying-carpet...), color, color2, material, condition (new, rusty, damaged, burning), marking (police, medic, military, pirate, royal, racing, taxi, fire), cargo, lights, view (topdown, side or top), dirs (8, 4 or 1), size (32 to 128: a step of a third from the type's own size around its true length) and animations (still, idle, move, destroyed).",
  "fields": {
    "kind": {
      "description": "What to draw: items (icons and loot), character (an RPG character with directions and animations; every frame is one square cell of 16, 32, 64 or 128 px, the smallest that holds that character's biggest pose, the feet on one row reported as feetRow, and each direction's figure centred on its own frames with its feet column reported in anchors (a game lines directions up on a turn by it; the .tres pads each frame so a centred AnimatedSprite2D does that by itself): a short plain 24 px villager 32, most with their full jump 64), props (everything else in a game world: barrels, furniture, dungeon and sci-fi objects, trees, plants and rocks) animals (four-legged animals, from a mouse to a dragon, with directions and animations), creatures (every other enemy and living thing: slimes, bats, birds, insects, snakes, crawlers, fish, plant monsters, constructs, elementals and bosses, with directions and animations) or tiles (a tileset: top-down terrain, floors, liquids and walls with an autotile set, or a side-view platformer ground set with its level pieces; also what type 'tileset' draws), effects (animated strips: projectiles, impacts and explosions, fire, smoke, weather, status marks), ui (HUD parts, panels, buttons, input prompts, or a whole kit), buildings (large structures: houses, shops, farm buildings, churches, castles and towers, fantasy places, lighthouses, big tents, modern and sci-fi buildings, bridges and gates) vehicles (carts, cars, trucks, a tank, trains, boats and ships, planes, a helicopter, spaceships, a flying carpet, with directions and idle, move and destroyed animations), backgrounds (a layered parallax background that scrolls: day, sunset, night, dusk forest, snowy mountains, alien world, desert), planets (a rotating planet, gas giant, star or asteroid, with rings and clouds) or liquids (a seamless looping animated water, lava, acid or waterfall tile); or, in 3D (Voidless Monarch 3D, see mode), items3d (a voxel weapon, gun, hat, crown, helmet, armour, boots, tool, torch, key, book, potion, bag, coin, gem, food…), props3d (furniture, a crate, chest, barrel, sign, fence, lamp post, campfire, statue, gravestone, well, fountain, a tree, palm, bush, flower, mushroom, rock, crystal, cactus…), buildings3d (a house, shop, tavern, tower, castle, windmill, tent, hut, barn, church, lighthouse, bridge, wall, gate) or vehicles3d (a car, truck, bus, tank, bike, train, wagon, plane, helicopter, boat, ship, spaceship, tractor), each as a GLB and a sprite stack, or character3d, animals3d and creatures3d (a rigged voxel knight, wizard, dwarf, goblin… or horse, lion, elephant, dragon… or parrot, owl, snake, shark, spider, slime, ghost…: a skinned, animated GLB and a sprite stack per frame). Every sprite (character, animals, creatures, vehicles, a single item, prop or building, an effect) comes out on a 128x128 canvas, never scaled up: what stands has its lowest pixel on row 112 and is centred across, items and effects are centred, a clear margin of 8 px stays round it (16 on 256), and what does not fit with that margin uses 256x256 (ground row 224) or 512x512 by the same rules; every frame of every animation and direction is on the same canvas at the same place. Animals, creatures, vehicles, props and buildings are drawn at one true scale with the 51 px (1.8 m) character, about 28 px a metre: a cat 14 px (smallest things 12), a wolf 23, a horse 68, an elephant 90, a barrel 28, a car 127 px long, a cottage 170 tall; vehicles stop at 160 px and props and buildings at 416 (a galleon, a castle are smaller than real). Items are icons at their own 16 to 32 px. Tiles, backgrounds, planets, liquids, UI parts and packed sheets of many items, props or buildings keep their own sizes. Default: from type and the prompt",
      "enum": [
        "items",
        "character",
        "props",
        "animals",
        "tiles",
        "creatures",
        "effects",
        "ui",
        "buildings",
        "vehicles",
        "backgrounds",
        "planets",
        "liquids",
        "props3d",
        "character3d",
        "animals3d",
        "items3d",
        "buildings3d",
        "vehicles3d",
        "creatures3d"
      ]
    },
    "mode": {
      "description": "Voidless Monarch 3D: '3d' makes a voxel model, handed out as a GLB and a sprite stack (a slice strip and an 8, 16 or 32-direction sheet; the first image is a turntable GIF of the stack, 32 angles at camera 0.7) for fake-3D top-down games: items3d, props3d, buildings3d and vehicles3d (options object, variant (its shape: wizard|top-hat|cowboy… for a hat, katana|rapier… for a sword, pirate|viking|steam for a ship), color, color2, material (items: iron, steel, gold, silver, bronze, wood, stone, bone, crystal, obsidian, leather, cloth, glass; buildings: plaster, wood, log, stone, brick, sandstone), roof_color, wood, metal, leaves, size small|medium|large, directions, squash, step; a thing not made yet gets the closest, and the reply says so) and character3d (a rigged humanoid: archetype, skin, hair, hairColor, headwear, headwearColor, top, topColor, legsColor, cape, capeColor, held, offhand, build (slim, average, broad, child, tall, stocky, huge), beard, ears; 39 classes from knight and wizard to blacksmith, cowboy, astronaut, elf, dwarf, goblin, orc, troll, vampire, demon and golem; a skinned GLB with idle, walk, run and attack, and a sprite stack per frame), animals3d (54 four-legged species, dogs and cats to elephants, crocodiles, frogs, a unicorn, a dragon: species or group, color, color2, pattern, saddle, armor, wings, mane, horns, size; idle, walk and run, a hopper's hop, a winged one's fly) and creatures3d (birds: chicken, duck, crow, owl, parrot, eagle, seagull, penguin, flamingo, peacock, phoenix…; a bat, fish and sharks, snakes, worms and eels, spiders, crabs and scorpions, slimes, a ghost, a flying eye, a mimic: species or group, color, color2, pattern, size small|medium|large|giant; each its own clips: fly and glide, swim, slither, bounce, float…). A thing or creature not made yet gets the closest one, and the reply says so. '2d' keeps it pixel art. Default: from the prompt ('a 3D red car', 'stacked crate', 'voxel house' are 3D)",
      "enum": [
        "2d",
        "3d"
      ]
    },
    "seed": {
      "description": "Same seed and options, same result (default: random)"
    },
    "count": {
      "description": "items, props: how many sprites on the sheet"
    },
    "types": {
      "description": "items: sword, potion, shield...; props (244 types): barrel, crate, table, pillar, terminal, windmill, cannon, minecart, boat, oak, pine, fruit-tree, bush, rock, flower, wheat, pond..."
    },
    "category": {
      "description": "props, with no types: a whole group (containers, furniture, village, dungeon, magic, scifi, castle, graveyard, farm, camp, mine, dock, roads, shop, snow, trees, plants, ground, rocks, water, crops, shore) or nature (a mix of what the biome grows)"
    },
    "element": {
      "description": "items, character: fire, ice, poison, holy, shadow, lightning, arcane, nature, blood"
    },
    "rarity": {
      "description": "items: common, uncommon, rare, epic, legendary or random"
    },
    "biome": {
      "description": "props: the colours and mix of trees, plants and rocks",
      "enum": [
        "forest",
        "autumn",
        "winter",
        "desert",
        "swamp",
        "tropical"
      ]
    },
    "theme": {
      "description": "props: the materials, colours and mix of made things (village, dungeon, royal, haunted, desert, snow, scifi); tiles: the biome or setting (forest, desert, snow, swamp, volcano, cave, dungeon, castle, town, beach, scifi, candy, haunted, farm)",
      "enum": [
        "village",
        "dungeon",
        "royal",
        "haunted",
        "desert",
        "snow",
        "scifi",
        "forest",
        "swamp",
        "volcano",
        "cave",
        "castle",
        "town",
        "beach",
        "candy",
        "farm"
      ]
    },
    "lit": {
      "description": "props: fires, lamps and screens lit or out (default: the seed decides)"
    },
    "open": {
      "description": "props: chests, doors and coffins open or closed (default: the seed decides)"
    },
    "species": {
      "description": "character: human, elf, dwarf, goblin, orc, ogre, troll, skeleton, zombie, mummy, lich, vampire, mushroom (red, brown, blue or purple cap: skin), animal folk on two legs (wolf, dog, cat, fox, rabbit, bear, pig, cow, goat, lion, monkey, elephant, ratfolk, lizard, frog, turtle, owl, duck, bird = birdfolk), minotaur, kobold, dragonborn, demon, imp, gargoyle, satyr, yeti, cyclops, octopus (mind flayer), robot, ghost, fairy, angel, slime, treant, golem, alien, snowman, scarecrow, pumpkin, gnome, halfling, fish, insect, harpy, mermaid, naga (hooded, scaled serpent tail), lamia (smooth serpent tail), centaur, arachne (spider body), wisp (a floating flame), djinn, giant, elementals (fire-elemental, water-elemental, earth-elemental, air-elemental), shadow, plant, clockwork, wraith, banshee"
    },
    "color": {
      "description": "items: a colour for every item's main part (red, crimson, teal, navy, brown, gold, silver... or a hex; secondary_color takes the same for the hilt, trim or bottle); props: the thing itself (a red door; the leaves, petals, caps, crystals or stone of a tree, plant or rock), a colour name or a hex"
    },
    "trunk_color": {
      "description": "props: the trunk, bark or stem of a tree or plant, a colour name or a hex"
    },
    "fruit_color": {
      "description": "props: the fruit, berries or flowers of a bush or tree, a colour name or a hex"
    },
    "state": {
      "description": "props: broken, mossy, overgrown, snowy, burning or burnt"
    },
    "growth": {
      "description": "props: sapling, small, large or giant"
    },
    "view": {
      "description": "character: topdown (3/4 RPG, 8 directions), platformer (side view, right and left) or tall; tiles: topdown or platformer; buildings: topdown or side (the flat front); vehicles: topdown, side or top (straight from above). Default: from the prompt, else from dimension ('2d' platformer, otherwise topdown)",
      "enum": [
        "topdown",
        "platformer",
        "tall",
        "side",
        "top"
      ]
    },
    "animations": {
      "description": "character, animals, creatures: what to draw (default still; animals have no jump; a creature has still, idle, move, attack, hurt and death; a vehicle still, idle, move and destroyed)"
    },
    "directions": {
      "description": "character, animals, creatures, vehicles: only these directions (down, down-right, right, up-right, up, up-left, left, down-left); 3D: how many directions the sheet has, 8, 16 or 32"
    },
    "style": {
      "description": "Pixel-art look, for every kind (default shaded; bold for a platformer character): flat, handheld (4 greens), 8bit, soft (pastel), dark, bold, 16bit (rich, dithered shadows), 1bit (black and white, dithered), pico8 (a fixed 16-colour palette), nes (3 colours a part from a fixed retro palette), hibit (smooth, no outline) or custom (palette)",
      "enum": [
        "shaded",
        "flat",
        "handheld",
        "8bit",
        "soft",
        "dark",
        "bold",
        "16bit",
        "1bit",
        "pico8",
        "nes",
        "hibit",
        "custom"
      ]
    },
    "palette": {
      "description": "Draw only in these colours, 2D and 3D: a named palette (pico8, gameboy, nes, endesga32, endesga64, sweetie16, resurrect64, aap64, apollo, pear36, lospec500, steamlords, oil6, twilight5, islandjoy16, fantasy24, zughy32, cga, c64, zxspectrum, 1bit) or hex codes (a list, or one string like \"#1a1c2c #5d275d #b13e53\"); 2 to 64. Every pixel, outline included, is one of its colours. A palette named in the prompt (\"pico-8 knight\") or hex codes there work too"
    },
    "outline": {
      "description": "colored (default), none, black, white or a hex colour; 3D: true for a dark outline round the stack"
    },
    "heldColor": {
      "description": "character: what the held item is made of: steel, gold, red, blue, green, purple, black, white, bone, wood or a hex colour"
    },
    "size": {
      "description": "3D: small, medium, large or giant. Sprite px: items 16, 24 or 32; props 16, 32, 48 or 64 (a step of a third from 32 around its true size: 16 x0.75, 48 x1.33, 64 x1.78); tiles 16, 24, 32 or 48; platformer character 24 or 32 (default: generate_image's size when it is one of these)"
    },
    "scale": {
      "description": "Scale the returned images up, nearest neighbour (default 1)"
    },
    "save": {
      "description": "Also save the result to the library (free, private)"
    },
    "morph": {
      "description": "Any kind, 2D and 3D: the composition (read from the prompt when left out: \"lizard man\", \"lizard car\", \"fire horse\", \"potion with a lizard face\", \"centaur archer\"). { themes: [concepts, the first strongest: any animal or creature species (lizard, wolf, owl, shark, octopus, spider…), a material (stone, ice, crystal, gold, wood, slime, bone, robot, ghost, lava…), an element (fire, lightning, poison, holy, shadow, arcane) or a style (pirate, steampunk, scifi, candy, royal, viking, spooky, cute…)], body: humanoid | centaur | naga | merfolk | arachne (a person's upper body on a horse, a coil, a fish's tail or a spider), lower: the taur's lower species, head: a species whose head a being has, face: a species whose face goes on a thing, tail, wings (feather, bat, dragon, insect), horns (bull, ram, goat, antlers, demon, unicorn), ears, arms (wings, tentacles, claws), legs (digitigrade, hooves, talons, paws), back (shell, spikes, fins), hat (tricorn, top-hat, crown, wizard-hat…), colors: [main, accent], strength 0.2-1 }. Named hybrids are presets: lizardfolk, kobold, dragonborn, minotaur, centaur, satyr, harpy, birdfolk, catfolk, werewolf, merfolk, naga, arachne, griffin, chimera, pegasus, jackalope, owlbear. Copyrighted characters are never made: their names are dropped and the reply says so."
    }
  }
};
const MONARCH_SHARED_FIELDS = new Set(["kind", "mode", "morph", "outline", "palette", "save", "scale", "seed", "size", "style", "types"]);
const MONARCH_KIND_FIELDS = {"items": ["count", "category", "element", "rarity", "color"], "props": ["count", "biome", "theme", "lit", "open", "color", "trunk_color", "fruit_color", "state", "growth"], "character": ["species", "view", "animations", "directions", "heldColor"], "animals": ["animations", "directions"], "creatures": ["animations", "directions"], "tiles": ["theme", "view"], "effects": [], "ui": ["rarity"], "buildings": ["count", "theme", "lit", "open", "view"], "vehicles": ["view", "animations", "directions"], "backgrounds": [], "planets": [], "liquids": [], "items3d": ["directions"], "props3d": ["directions"], "buildings3d": ["directions"], "vehicles3d": ["directions"], "character3d": ["directions"], "animals3d": ["directions"], "creatures3d": ["directions"]};

/**
 * Format the Voidless Monarch (`generate_image` `free` field) options guide, optionally narrowed to one
 * `kind` so agents using Monarch only load the options relevant to what they are drawing.
 */
export function monarchOptionsText(kind) {
  const lines = [
    kind ? `# Voidless Monarch options — ${kind}` : "# Voidless Monarch (model 'free') options",
    "",
    MONARCH_OPTIONS_DOCS.overview,
    "",
    `Available kinds: ${FREE_KINDS.join(", ")}`,
    "",
    "## Options",
  ];
  const wanted = kind && MONARCH_KIND_FIELDS[kind]
    ? new Set([...MONARCH_SHARED_FIELDS, ...MONARCH_KIND_FIELDS[kind]])
    : null;
  for (const [name, info] of Object.entries(MONARCH_OPTIONS_DOCS.fields)) {
    if (wanted && !wanted.has(name)) continue;
    const enumNote = Array.isArray(info.enum) ? ` [${info.enum.join(" | ")}]` : "";
    lines.push(`- **${name}**${enumNote}: ${info.description}`);
  }
  return lines.join("\n");
}

// The video model's two shapes, as the app's video generator and editor offer them (the video route
// refuses others).
export const VIDEO_SIZES = { "16:9": { width: 864, height: 496 }, "9:16": { width: 496, height: 864 } };
const videoAspect = z.enum(["16:9", "9:16"]).default("16:9")
  .describe("The clip's shape: '16:9' landscape (864x496, default) or '9:16' portrait (496x864)");

/**
 * extend_video's reference images: the video's own, as the app's editor sends them: the references set in the
 * editor, else the images the video was generated from. Strings only, up to 7.
 */
export function videoReferences(meta = {}) {
  const pick = (list) => (Array.isArray(list) ? list.filter((r) => typeof r === "string" && r.trim()) : []);
  const editor = pick(meta && meta.editor_references);
  return (editor.length ? editor : pick(meta && meta.ref_images)).slice(0, 7);
}

/** A size field that takes exactly these values (numbers, plus any string literal such as "4k"). */
export function sizeSchema(...sizes) {
  return z.union(sizes.map((s) => z.literal(s)));
}

// From package.json, so /health, the client header and serverInfo (what directory inspectors record)
// can't fall behind the release again: this constant said 1.7.0 while 1.8.2 shipped (Nov 9 2026).
export const VERSION = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
const BASE_URL = process.env.VOIDLESS_API_URL || "https://api.voidless.dev";
const CDN_URL = "https://cdn.voidless.dev";
// Where asset links point. Results link to the asset's page in the app rather than to raw GIFs: the
// page plays every animation and holds the rotations, edits and downloads. A local API (our own dev
// setup) defaults to the local app; VOIDLESS_APP_URL overrides either.
const APP_URL = (
  process.env.VOIDLESS_APP_URL ||
  (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE_URL) ? "http://localhost:4200" : "https://voidless.dev")
).replace(/\/$/, "");

// Inline previews are still frames (from the middle of a clip, not its GIF): an animation GIF is ~600 KB
// and most clients show only its first frame anyway. The GIF stays in the text as a link. Capped so a
// call that returns a whole set does not flood the context; 8 covers one 8-direction set.
const MAX_INLINE_IMAGES = 8;
// Inline previews are shrunk to this longest side (a 1024 artwork was ~1.5 MB as base64, one result could
// carry eight), and one reply's previews together stay under INLINE_BUDGET characters of base64; the rest
// are left to the links and the gallery, which show them at full size.
export const INLINE_MAX_SIDE = 256;
export const INLINE_BUDGET = 300_000;
// The budget left in the reply being built (one per tool call, set by tool()).
const inlineBudget = new AsyncLocalStorage();

/** Box-average downscale of decoded RGBA ({ width, height, data }); keeps edges clean on smooth art. */
export function shrink(img, w, h) {
  if (img.width === w && img.height === h) return img;
  const out = Buffer.alloc(w * h * 4);
  const sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
        const i = (yy * img.width + xx) * 4, al = img.data[i + 3];
        r += img.data[i] * al; g += img.data[i + 1] * al; b += img.data[i + 2] * al; a += al; n++;
      }
      const o = (y * w + x) * 4;
      if (a) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
      out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, data: out };
}

/** Nearest-neighbour downscale: pixel art stays crisp, with no blended colours. */
function nearest(img, w, h) {
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / w));
      img.data.copy(out, (y * w + x) * 4, (sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4);
    }
  }
  return { width: w, height: h, data: out };
}

/** Pixel art has few colours (Voidless caps them at 64); a smooth render has thousands. */
function looksPixel(img, limit = 96) {
  const seen = new Set();
  const step = Math.max(1, Math.floor((img.width * img.height) / 65536));
  for (let p = 0; p < img.width * img.height; p += step) {
    const i = p * 4;
    if (img.data[i + 3] < 128) continue;
    seen.add((img.data[i] << 16) | (img.data[i + 1] << 8) | img.data[i + 2]);
    if (seen.size > limit) return false;
  }
  return true;
}

/**
 * A PNG as an inline preview: unchanged when its longest side is `maxSide` or less, else shrunk to it
 * (nearest-neighbour for pixel art, box-averaged otherwise). Anything that is not a readable PNG comes
 * back as it was.
 */
export function previewPng(buf, maxSide = INLINE_MAX_SIDE) {
  let img;
  try {
    img = PNG.sync.read(buf);
  } catch {
    return buf;
  }
  const side = Math.max(img.width, img.height);
  if (side <= maxSide) return buf;
  const w = Math.max(1, Math.round(img.width * maxSide / side));
  const h = Math.max(1, Math.round(img.height * maxSide / side));
  const small = looksPixel(img) ? nearest(img, w, h) : shrink(img, w, h);
  const png = new PNG({ width: w, height: h });
  small.data.copy(png.data);
  return PNG.sync.write(png, { colorType: 6 });
}

const GALLERY_URI = "ui://voidless/gallery.html";
const GALLERY_MIME = "text/html;profile=mcp-app";
const GALLERY_TOOLS = [
  "generate_image", "upload_image", "edit_image", "make_normal_map", "make_glow_map", "rotate_sprite", "animate_sprite", "generate_animation_set",
  "flip_left_side", "generate_video", "generate_sfx", "generate_music", "generate_3d_model", "get_asset",
  "list_assets", "extract_parts", "pixelate_image", "extend_video", "clean_up_sprite", "check_generation",
  "render_3d_sprites", "upload_3d_model", "resize_sprite", "match_palette", "generate_asset_set", "add_to_asset_set",
  "reprocess_animation", "list_styles",
];
const GALLERY_HTML = readFileSync(new URL("./gallery.html", import.meta.url), "utf8");

// Generations that can outlast Cloudflare's 100 s cut-off (HTTP 524). An animation set takes ~4
// minutes, so the tool used to report a failure while the job ran on, finished and charged; the
// assistant then retried and paid twice. These calls carry a job key, wait up to WAIT_MS, and if the
// job is still going the tool says so and check_generation fetches the result later (Strapi keeps
// it under the key: GET /generate/job/:key).
const LONG_PATHS = new Set([
  "/generate/image", "/generate/image-edit", "/generate/bbox-edit", "/generate/image-rotations", "/generate/image-parts",
  "/generate/image-animation", "/generate/multi-animation", "/generate/edit-frames", "/generate/custom-motion",
  "/generate/video", "/generate/video-extend",
  "/generate/sfx", "/generate/music", "/generate/3d-model", "/generate/model-rig", "/generate/model-animation",
  "/generate/model-sprites", "/generate/asset-set",
  // Free, but a character with many clips takes minutes to resize.
  "/generate/resize", "/generate/match-palette",
]);
// 45 s, not longer: MCP clients give up on a tool call well before Cloudflare's 100 s (Claude's MCP proxy
// at ~60 s), and a call that times out on the client side never shows the job key below, so the
// assistant can't fetch the result and may pay for a second one. Reply with the job well inside that.
const WAIT_MS = Number(process.env.VOIDLESS_WAIT_MS) || 45_000;
// render_3d_sprites (3D model → 2D sprites on the server) is hidden since Nov 22 2026: the app's browser pixel pass
// looks better than the server render, and the app saves only that. Listed only with MODEL_SPRITES_ENABLED=1 (or
// "true") on this server; Strapi's /generate/model-sprites route still works. Other tools' texts name it only then.
const modelSpritesOn = () => /^(1|true)$/i.test(String(process.env.MODEL_SPRITES_ENABLED ?? "0").trim());
const CUT_OFF = /\((502|504|520|522|524)\)|fetch failed|ECONNRESET|socket|terminated|other side closed/i;

class PendingJob extends Error {
  constructor(key, path) {
    super(`Still running: ${key}`);
    this.key = key;
    this.path = path;
  }
}

// A finished job whose full result the server no longer has (kept as a summary on its log): what it
// made, and where to look, instead of a result the tool could format.
class RestoredJob extends Error {
  constructor(result) {
    super(result?.message || "Finished.");
    this.result = result;
  }
}

function restoredText(result) {
  const ids = Array.isArray(result?.assetIds) ? result.assetIds : [];
  return [
    `Done. ${result?.message || "The generation finished."}`,
    ids.length ? `Asset${ids.length === 1 ? "" : "s"}: ${ids.join(", ")}` : null,
    Array.isArray(result?.frameIds) && result.frameIds.length ? `New frame ids: ${result.frameIds.join(", ")}` : null,
    "It has already been made and charged: do not run it again.",
  ].filter(Boolean).join("\n");
}

/**
 * A long call's job key (X-Idempotency-Key): `mcp-<route>.<asset id>-<uuid>`, e.g.
 * "mcp-image-animation.123-…". The route and the asset the call was about are all check_generation needs
 * to format the stored result as the tool would have; Strapi takes [A-Za-z0-9_.:-], 8-100 characters.
 */
export function jobKey(path, body = {}) {
  const route = String(path || "").replace(/^\/generate\//, "").replace(/[^a-z0-9-]/gi, "-").slice(0, 30);
  const raw = body && (body.id ?? body.assetId);
  const id = Number.isInteger(raw) && raw > 0 ? raw : 0;
  return `mcp-${route}.${id}-${randomUUID()}`;
}

/** { path, id } from a jobKey, or null for any other key (older releases sent `mcp-<uuid>`). */
export function parseJobKey(key) {
  const m = /^mcp-([a-z0-9-]+)\.(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(String(key || ""));
  return m ? { path: `/generate/${m[1]}`, id: Number(m[2]) || null } : null;
}

// `transport` is "stdio" (index.js) or "hosted" (http.js). Every API call says it comes from the MCP
// server, so Voidless can tell these generations from the web app's and from direct API use.
// generate_animation_set without expectedCost: the plan Strapi answered (planOnly), to show before anything
// is charged. A preset makes every one of its actions for each image, so the clip list is spelled out.
export function animationPlanText(plan) {
  const clips = Array.isArray(plan?.clips) ? plan.clips : [];
  return [
    `Plan (nothing charged yet): ${plan?.summary || `${clips.length} clip${clips.length === 1 ? "" : "s"}`}.`,
    `Total: ${plan?.cost} credits.`,
    "Show this to the user. To make it, call generate_animation_set again with the same arguments and " +
      `expectedCost: ${plan?.cost}.`,
  ].join("\n");
}

/**
 * get_animation_presets' price line, from what the server says it runs now (the presets endpoint's
 * `engine`): per clip (every clip its own call, the default), or per pass when one call draws up to
 * `passCells` clips of an action together. The tool texts point here rather than repeat a price.
 */
export function animationPriceText(data = {}) {
  const n = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const perClip = n(data.pricePerClip, 15);
  const perHdClip = n(data.pricePerHdClip, 25);
  const perHdRunClip = n(data.pricePerHdRunClip, 30);
  const clips = `${perClip} credits per clip, ${perHdClip} for a 1024 HD image (drawn at 1080P), ${perHdRunClip} for a ` +
    "looping walk/run on a 1024 HD image (a 2 s clip)";
  const price = data.engine === "omni" && Number(data.pricePerPass) > 0
    ? `${data.pricePerPass} credits per pass: one pass draws up to ${n(data.passCells, 6)} clips of one action together ` +
      `(the facings of a character, or several sprites); an action with a single clip is one clip at ${clips}`
    : clips;
  return `Price: ${price}. Mirrored left-side clips are free and failed clips are refunded. ` +
    `generate_animation_set shows the exact total before charging. Up to ${n(data.maxImages, 12)} images per run.`;
}

// What a failed call says when the server's answer carried no message of its own (not JSON, or no
// message in it). The status stays in the "Voidless API error (502)" prefix, which CUT_OFF reads.
export function plainHttpError(status) {
  if (status === 401) return "The Voidless API key was not accepted.";
  if (status === 403) return "This account cannot do that.";
  if (status === 404) return "Not found.";
  if (status === 429) return "Too many requests at once. Try again in a minute.";
  if (status === 502 || status === 503 || status === 504) return "Voidless did not answer in time. Try again in a minute.";
  if (status >= 500) return "Something went wrong on the Voidless server. Try again in a minute.";
  return "The request was refused.";
}

// `fetchFile` loads a stored file's URL (inlineImage, fetchPng). A stored value can be a full URL, so the
// hosted server passes a fetch that only reaches public addresses (free/netguard.js publicFetch).
export function createVoidlessServer(API_KEY, transport = "stdio", { fetchFile = (...args) => fetch(...args) } = {}) {
  const CLIENT = `mcp/${VERSION} (${transport})`;
  async function api(method, path, body, headers = {}) {
    const res = await fetch(`${BASE_URL}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY, "X-Voidless-Client": CLIENT, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    let data;
    const text = await res.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }

    if (!res.ok) {
      // A body that is not JSON (a proxy's HTML 502 page, a bare stack trace) is never passed on.
      let msg = data?.error?.message || data?.message || plainHttpError(res.status);
      if (res.status === 429) {
        const wait = Number(res.headers?.get?.("retry-after"));
        if (Number.isFinite(wait) && wait > 0 && !/try again in/i.test(msg)) msg += ` Try again in ${Math.ceil(wait)} seconds.`;
      }
      if (
        (res.status === 402 || /not enough credits|out of credits|insufficient credits/i.test(msg)) &&
        !/voidless\.dev\/pricing/i.test(msg)
      ) {
        msg += " Top up from CA$5 or get 2,500 cr/mo with Voidless+ Monthly (CA$19/mo) at https://voidless.dev/pricing.";
      }
      throw new Error(`Voidless API error (${res.status}): ${msg}`);
    }
    return data;
  }

  const apiGet = (path) => api("GET", path);
  const apiPut = (path, body) => api("PUT", path, body);

  async function apiPost(path, body) {
    if (!LONG_PATHS.has(path)) return api("POST", path, body);
    // The key names the route and the asset, so check_generation can format the stored result like the
    // tool would have from nothing but the key: the hosted server is a new server per request, and a
    // local one may have restarted, so nothing about the call is kept in memory (jobKey / parseJobKey).
    const key = jobKey(path, body);
    const call = api("POST", path, body, { "X-Idempotency-Key": key }).then((v) => ({ v }), (e) => ({ e }));
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), WAIT_MS); });
    try {
      const out = await Promise.race([call, timeout]);
      if (out === null) throw new PendingJob(key, path);
      // The connection was cut but the job may well be running: check, do not report a failure.
      if (out.e) throw CUT_OFF.test(String(out.e.message || out.e)) ? new PendingJob(key, path) : out.e;
      // The server already had this key (a resend): it answers with that job's state instead of
      // running it again -- still going (202), or done but only a summary kept.
      if (out.v && out.v.job === key && out.v.status === "running") throw new PendingJob(key, path);
      if (out.v && out.v.restored) throw new RestoredJob(out.v);
      return out.v;
    } finally {
      clearTimeout(timer);
    }
  }

  function pendingResult(key) {
    return {
      content: [{
        type: "text",
        text: `Still generating — this kind of job can take 2 to 5 minutes. Job: ${key}\n` +
          "It keeps running and its credits are already reserved. Do NOT call this tool again: that would " +
          `make (and charge for) a second one. Call check_generation with job "${key}" in about a minute ` +
          "to get the result.",
      }],
    };
  }

  // Tool errors go back to the model as text it can act on, not as a protocol failure.
  function tool(handler) {
    return async (args) => inlineBudget.run({ left: INLINE_BUDGET, skipped: 0 }, async () => {
      try {
        const out = await handler(args);
        const budget = inlineBudget.getStore();
        if (budget.skipped && out && Array.isArray(out.content)) {
          out.content.push({ type: "text", text: `${budget.skipped} more preview${budget.skipped === 1 ? " was" : "s were"} ` +
            "left out to keep this reply small: the links above (and the gallery) show every image at full size." });
        }
        return out;
      } catch (err) {
        if (err instanceof PendingJob) return pendingResult(err.key);
        if (err instanceof RestoredJob) return { content: [{ type: "text", text: restoredText(err.result) }] };
        return { isError: true, content: [{ type: "text", text: String(err.message || err) }] };
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------

  function mimeFromPath(filePath) {
    const ext = String(filePath || "").split(".").pop().toLowerCase();
    const map = {
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
      mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4", webm: "video/webm",
      glb: "model/gltf-binary", gltf: "model/gltf+json",
    };
    return map[ext] || "application/octet-stream";
  }

  // Stored keys are R2 paths (assets/<uid>/…) or Drive refs (gdrive:…), which have no public URL.
  function cdnUrl(key) {
    if (!key || typeof key !== "string") return null;
    if (/^https?:\/\//.test(key)) return key;
    if (key.startsWith("gdrive:")) return null;
    return `${CDN_URL}/${key.replace(/^\/+/, "")}`;
  }

  // The image that shows what a frame is. For an animation that is a frame from the middle: every clip
  // starts (and loops back) on the sprite's resting pose, so its first frame made a dash or an attack
  // look like the character standing still.
  function stillOf(frame) {
    const images = Array.isArray(frame?.images) ? frame.images : [];
    if (!images.length) return frame?.gif;
    return frame.type === "animation" ? images[Math.floor(images.length / 2)] : images[0];
  }

  // A preview of a stored image for the reply: a PNG shrunk to INLINE_MAX_SIDE, within the reply's budget
  // (INLINE_BUDGET); null when it can't be loaded or the budget is spent (tool() then says so).
  async function inlineImage(key) {
    const url = cdnUrl(key);
    if (!url || !mimeFromPath(url).startsWith("image/")) return null;
    const budget = inlineBudget.getStore();
    if (budget && budget.left <= 0) {
      budget.skipped++;
      return null;
    }
    try {
      const res = await fetchFile(url);
      if (!res.ok) return null;
      let buf = Buffer.from(await res.arrayBuffer());
      const isPng = buf.slice(1, 4).toString() === "PNG";
      if (isPng) buf = previewPng(buf);
      const data = buf.toString("base64");
      if (budget) {
        // The first preview is always shown, whatever its size; later ones only while they fit.
        if (data.length > budget.left && budget.left < INLINE_BUDGET) {
          budget.skipped++;
          return null;
        }
        budget.left -= data.length;
      }
      return { type: "image", data, mimeType: isPng ? "image/png" : mimeFromPath(url) };
    } catch {
      return null;
    }
  }

  /** Previews of up to MAX_INLINE_IMAGES stored images, in order, skipping what can't be shown. */
  async function inlineImages(keys) {
    const out = [];
    for (const key of (keys || []).slice(0, MAX_INLINE_IMAGES)) {
      const image = await inlineImage(key);
      if (image) out.push(image);
    }
    return out;
  }

  function money(data) {
    const parts = [];
    if (typeof data?.cost === "number") parts.push(`Cost: ${data.cost} credits`);
    if (typeof data?.credits === "number") {
      const lowHint =
        data.credits < 100
          ? " (low balance — top up from CA$5 or get 2,500 cr/mo with Voidless+ Monthly for CA$19/mo at https://voidless.dev/pricing)"
          : "";
      parts.push(`Credits left: ${data.credits}${lowHint}`);
    }
    return parts.join(" · ");
  }

  // A rotation frame's `tags` field is its facings list ("right,up,left…"), which animation presets
  // read to match each image to a direction. It is not user tagging, and must not be overwritten.
  const isRotation = (frame) => String(frame?.type || "").startsWith("rotations");

  // One line per frame, carrying everything a follow-up call needs: the frame id (frameIndex /
  // items / frameId elsewhere) and the image keys (referenceFile / end_frame / imageIndex).
  function frameLine(frame, { allKeys = false } = {}) {
    const images = Array.isArray(frame.images) ? frame.images : [];
    const bits = [`frame ${frame.id}`, frame.type || "frame", frame.name ? `"${frame.name}"` : null];
    if (frame.tags) bits.push(`${isRotation(frame) ? "facings" : "tags"}: ${frame.tags}`);
    if (frame.size) bits.push(`${frame.size}px frames`);
    if (Number(frame.sprite_scale) > 0) bits.push(`sprite_scale ${frame.sprite_scale}`);
    const imageText =
      images.length <= 8 || allKeys
        ? images.map((k, i) => `      [${i}] ${k}`).join("\n")
        : `      ${images.length} images, first ${images[0]}, last ${images[images.length - 1]} (get_asset with frameId lists them all)`;
    return `  - ${bits.filter(Boolean).join(" · ")}${images.length ? "\n" + imageText : ""}`;
  }

  async function frameContent(frames, { inline = true } = {}) {
    const content = [];
    if (!frames?.length) return content;
    content.push({ type: "text", text: "New frames:\n" + frames.map(frameLine).join("\n") });
    if (inline) {
      for (const frame of frames.slice(0, MAX_INLINE_IMAGES)) {
        const image = await inlineImage(stillOf(frame));
        if (image) content.push(image);
      }
    }
    return content;
  }

  // Responses that create a new asset: { file, assetId, credits, cost, … }.
  // Which style preset an image was drawn in and why (the image route always picks exactly one).
  const STYLE_SOURCES = {
    explicit: "as asked",
    mapped: "nearest preset to the style given",
    prompt: "named in the prompt",
    default: "default",
  };
  function styleLine(data) {
    if (!data || !data.style || !STYLE_SOURCES[data.styleSource]) return null;
    const why = data.styleUnknown
      ? `default; no preset matches style "${data.styleUnknown}"`
      : data.styleSkipped
        ? `default; "${data.styleSkipped}" in the prompt needs size 512 or 1024`
        : STYLE_SOURCES[data.styleSource];
    const palette = data.palettePreset && data.palettePreset !== "none"
      ? ` · palette ${data.palettePreset}${data.paletteSource === "prompt" ? " (named in the prompt)" : ""}`
      : "";
    return `Style preset: ${data.style} (${why})${palette}`;
  }

  async function assetResult(data, label, extra = []) {
    const url = cdnUrl(data.file);
    const lines = [
      `${label} created.`,
      ...extra,
      data.assetId ? `Asset ID: ${data.assetId} · ${APP_URL}/asset/${data.assetId}` : null,
      url && !mimeFromPath(url).startsWith("image/") ? `File: ${url}` : null,
      data.thumbnail ? `Thumbnail: ${cdnUrl(data.thumbnail)}` : null,
      data.seed !== undefined ? `Seed: ${data.seed}` : null,
      money(data),
    ].filter(Boolean);
    const content = [{ type: "text", text: lines.join("\n") }];
    const image = await inlineImage(data.file);
    if (image) content.push(image);
    const link = data.assetId ? `${APP_URL}/asset/${data.assetId}` : undefined;
    const main = mediaItem(data.file, label, { link });
    const thumb = !main || main.kind === "audio" ? mediaItem(data.thumbnail, `${label} preview`, { link }) : null;
    return withGallery({ content }, [main, thumb], label);
  }

  // Responses that append frames to an existing asset: { frames, credits, cost }.
  async function framesResult(data, assetId, label) {
    const content = [
      {
        type: "text",
        // note: e.g. an end frame of another size was scaled to the start image's.
        text: [`${label} added to asset ${assetId} (${APP_URL}/asset/${assetId}).`, data.note, money(data)]
          .filter(Boolean)
          .join("\n"),
      },
    ];
    content.push(...(await frameContent(data.frames)));
    if (Array.isArray(data.missing) && data.missing.length) {
      content.push({ type: "text", text: `Skipped (could not be edited): ${JSON.stringify(data.missing)}` });
    }
    return withGallery({ content }, (data.frames || []).flatMap((f) => frameItems(f, assetId)), label);
  }

  // Multi-animation responses: { results: [{ assetId, frames, skipped? }], quality, cost, … }.
  // "2 sprites × 7 clips": one line for the shape of the set.
  function setSummary(data) {
    const made = (data.results || []).filter((r) => !r.skipped && !r.mirrored);
    if (!made.length) return null;
    const perAsset = new Map();
    for (const r of made) perAsset.set(r.assetId, (perAsset.get(r.assetId) || 0) + (r.frames || []).length);
    const counts = [...perAsset.values()];
    const total = counts.reduce((a, n) => a + n, 0);
    const sprites = perAsset.size;
    return counts.every((n) => n === counts[0])
      ? `${sprites} sprite${sprites === 1 ? "" : "s"} × ${counts[0]} clip${counts[0] === 1 ? "" : "s"}`
      : `${total} clips on ${sprites} sprite${sprites === 1 ? "" : "s"}`;
  }

  async function resultsContent(data, label) {
    const content = [
      {
        type: "text",
        text: [label, setSummary(data), data.quality ? `Quality: ${data.quality}` : null, money(data)].filter(Boolean).join("\n"),
      },
    ];
    let inlined = 0;
    for (const result of data.results || []) {
      if (result.skipped) {
        content.push({ type: "text", text: `Asset ${result.assetId}: skipped${result.error ? ` (${result.error})` : ""}` });
        continue;
      }
      // A clip that had to grow onto a bigger canvas: the character is the same pixel size, the frame bigger.
      const grown = (result.grown || []).map((g) => `"${g.name}" came out on ${g.size}px frames (the sprite is ${g.sourceSize}px)`);
      content.push({
        type: "text",
        text: `Asset ${result.assetId} (${APP_URL}/asset/${result.assetId}):\n` + (result.frames || []).map(frameLine).join("\n") +
          (grown.length ? `\n  Bigger canvas: ${grown.join("; ")}. The character is the same pixel size in every clip; ` +
            "line clips up by their feet anchor, don't scale them to one frame size." : ""),
      });
      for (const frame of result.frames || []) {
        if (inlined >= MAX_INLINE_IMAGES) break;
        const image = await inlineImage(stillOf(frame));
        if (image) {
          content.push(image);
          inlined++;
        }
      }
    }
    const items = (data.results || []).filter((r) => !r.skipped).flatMap((r) => (r.frames || []).flatMap((f) => frameItems(f, r.assetId)));
    return withGallery({ content }, items, label);
  }

  // ---------------------------------------------------------------------------
  // Replies of the long calls, by route: what the tool returns, and what check_generation returns for a
  // job that was still running, from the route and asset id in its key (parseJobKey) and the result the
  // server stored. Nothing else about the call is needed, so a new server (the hosted connector makes
  // one per request) or a restarted one formats it the same.
  // ---------------------------------------------------------------------------
  async function imageResult(data) {
    const out = await assetResult(data, "Image", [styleLine(data), tilesetText(data.tileset)]);
    // The layout as data too, for a client that slices the sheet itself.
    if (data.tileset && data.tileset.kind) out.structuredContent.tileset = { kind: data.tileset.kind, tile: data.tileset.tile };
    return out;
  }

  async function partsResult(data, id) {
    if (Array.isArray(data.assets)) {
      const assets = data.assets;
      const lines = [
        `Saved ${assets.length} item${assets.length === 1 ? "" : "s"}${id ? ` from asset ${id}` : ""} as new assets:`,
        ...assets.map((a) => `#${a.id} ${a.prompt} (${a.image_type}) · ${APP_URL}/asset/${a.id}`),
        money(data),
      ].filter(Boolean);
      const content = [{ type: "text", text: lines.join("\n") }];
      content.push(...(await inlineImages(assets.map((a) => a.file))));
      const items = assets.map((a) => mediaItem(a.file, `#${a.id} ${a.prompt || ""}`.trim(), { link: `${APP_URL}/asset/${a.id}` }));
      return withGallery({ content }, items, "Items");
    }
    // The ids returned here are off by (parts - 1): the server numbers from the last appended
    // frame. Point at get_asset instead of printing ids that would misdirect a follow-up call.
    const names = (data.frames || []).map((f) => f.name).filter(Boolean);
    return withGallery({
      content: [
        {
          type: "text",
          text: `Extracted ${names.length} parts from asset ${id}: ${names.join(", ")}.\n${money(data)}\nUse get_asset ${id} for their frame ids and image keys.`,
        },
      ],
    }, (data.frames || []).flatMap((f) => frameItems(f, id)), "Parts");
  }

  function extendResult(data, id) {
    const clips = (data.videos || []).map((v) => `- ${cdnUrl(v.file)}`).join("\n");
    const link = `${APP_URL}/asset/${id}`;
    return withGallery(
      { content: [{ type: "text", text: `Extended video ${id}:\n${clips}\n${money(data)}` }] },
      (data.videos || []).map((v, i) => mediaItem(v.file, `Extension ${i + 1}`, { link })),
      "Video extended"
    );
  }

  function rigResult(data, id) {
    return { content: [{ type: "text", text: `Rigged model ${id}: ${cdnUrl(data.rigged_glb || data.rigged_file)}\n${money(data)}` }] };
  }

  function modelAnimationResult(data, id, prompt) {
    const anim = data.animation || {};
    const name = anim.name || prompt || "animation";
    return {
      content: [{
        type: "text",
        text: [
          `Animation "${name}"${anim.id != null ? ` (id ${anim.id})` : ""} on model ${id}: ${cdnUrl(anim.file)}`,
          anim.id != null ? `${modelSpritesOn() ? `render_3d_sprites takes it as animation "${anim.id}"; ` : ""}animate_3d_model from_animation ${anim.id} copies it to another model.` : null,
          money(data),
        ].filter(Boolean).join("\n"),
      }],
    };
  }

  async function spritesResult(data, id) {
    const asset = await apiGet(`/assets/${data.assetId}`).catch(() => null);
    const name = String(data.animation?.name || "still").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    // This render's clips: marked as made from this model on the server (a re-render keeps their ids).
    const all = ((asset?.meta_data?.frames) || []).map((f, i) => (f && f.id === undefined ? { ...f, id: i } : f));
    const named = all.filter((f) => f && !f.archived && f.type === "animation" && String(f.name || "").startsWith(`${name}-`));
    const marked = named.filter((f) => f.from_model && f.from_model.server && (!id || Number(f.from_model.id) === Number(id)));
    const made = (marked.length ? marked : named).slice(-(data.directions || []).length || undefined);
    const dirs = data.directions || [];
    const head = [
      `${data.animation ? `"${data.animation.name}"` : "The model standing"} rendered from 3D: ` +
        `${dirs.length} direction${dirs.length === 1 ? "" : "s"} ` +
        `(${dirs.join(", ")}), ${data.frameCount} frame${data.frameCount === 1 ? "" : "s"} each at ${data.size} px, ${data.fps} fps.`,
      `${data.added ? "Added to" : "Saved as"} sprite asset ${data.assetId} (${APP_URL}/asset/${data.assetId})${id ? `, linked to model ${id}` : ""}.`,
      data.replaced ? `Replaced the earlier render of this move (${data.replaced} frame set${data.replaced === 1 ? "" : "s"}, same ids).` : null,
      money(data),
    ].filter(Boolean).join("\n");
    const content = [{ type: "text", text: head }];
    if (made.length) content.push(...(await frameContent(made)));
    return withGallery({ content }, made.flatMap((f) => frameItems(f, data.assetId)), "3D sprites");
  }

  async function resizeResult(data, id) {
    const asset = data.asset || {};
    const md = asset.meta_data || {};
    const link = `${APP_URL}/asset/${asset.id}`;
    const skipped = Array.isArray(data.skipped) ? data.skipped : [];
    const lines = [
      `Resized asset ${id} into a new asset: ${md.size} px, ${md.colours} colours. The original is unchanged. Free.`,
      `Asset ID: ${asset.id} · ${link}`,
      Array.isArray(data.palette) && data.palette.length ? `Palette: ${data.palette.join(" ")}` : null,
      skipped.length ? `${skipped.length} frame set(s) were left out: ` +
        skipped.map((x) => (x && typeof x === "object" ? `${x.name || `frame ${x.id}`} (${x.reason || "no stored renders"})` : `frame ${x}`)).join("; ") +
        "." : null,
    ].filter(Boolean);
    const content = [{ type: "text", text: lines.join("\n") }];
    const frames = (md.frames || []).filter((f) => !f.archived);
    if (frames.length) content.push({ type: "text", text: "Frames:\n" + frames.map(frameLine).join("\n") });
    content.push(...(await inlineImages([asset.file])));
    const items = [mediaItem(asset.file, "Resized", { link }), ...frames.flatMap((f) => frameItems(f, asset.id))];
    return withGallery({ content }, items, "Resized");
  }

  async function matchResult(data) {
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const shared = Array.isArray(data.palette) ? data.palette : [];
    const lines = [
      `Matched ${assets.length} sprite${assets.length === 1 ? "" : "s"} on one ${shared.length}-colour palette. Originals unchanged. Free.`,
      ...assets.map((a) => `Asset ${a.meta_data?.derived_from?.assetId} -> new asset ${a.id} · ${APP_URL}/asset/${a.id}`),
      `Palette: ${shared.join(" ")}`,
      Array.isArray(data.skipped) && data.skipped.length ? `Not matched: ${data.skipped.join(", ")}` : null,
    ].filter(Boolean);
    const content = [{ type: "text", text: lines.join("\n") }];
    content.push(...(await inlineImages(assets.map((a) => a.file))));
    const items = assets.map((a) => mediaItem(a.file, `#${a.id}`, { link: `${APP_URL}/asset/${a.id}` }));
    return withGallery({ content }, items, "Palette matched");
  }

  const FORMAT = {
    "/generate/image": (d) => imageResult(d),
    "/generate/image-edit": (d, id) => framesResult(d, id, "Edit"),
    "/generate/bbox-edit": (d, id) => framesResult(d, id, "Edit"),
    "/generate/image-rotations": (d, id) => framesResult(d, id, "8-way rotation"),
    "/generate/image-parts": (d, id) => partsResult(d, id),
    "/generate/image-animation": (d, id) => framesResult(d, id, "Animation"),
    "/generate/edit-frames": (d, id) => framesResult(d, id, "Animation"),
    "/generate/multi-animation": (d) => resultsContent(d, "Animation set generated."),
    "/generate/video": (d) => assetResult(d, "Video"),
    "/generate/video-extend": (d, id) => extendResult(d, id),
    "/generate/sfx": (d) => assetResult(d, "Sound effect"),
    "/generate/music": (d) => assetResult(d, "Music"),
    "/generate/3d-model": (d) => assetResult(d, "3D model"),
    "/generate/model-rig": (d, id) => rigResult(d, id),
    "/generate/model-animation": (d, id) => modelAnimationResult(d, id),
    "/generate/model-sprites": (d, id) => spritesResult(d, id),
    "/generate/asset-set": (d) => assetSetResult(d, "Asset set"),
    "/generate/resize": (d, id) => resizeResult(d, id),
    "/generate/match-palette": (d) => matchResult(d),
  };

  /** A finished job's stored result as its tool would have answered: by the route in its key, else by its shape. */
  async function storedResult(job, result) {
    const r = result && typeof result === "object" ? result : {};
    const parsed = parseJobKey(job);
    if (parsed && FORMAT[parsed.path]) return FORMAT[parsed.path](r, parsed.id);
    // A key from an older release: read the result's shape.
    if (Array.isArray(r.results)) return resultsContent(r, "Generation finished.");
    if (Array.isArray(r.pieces) || Array.isArray(r.sheets)) return assetSetResult(r, "Asset set");
    if (r.assetId && r.file) return assetResult(r, "Result");
    if (Array.isArray(r.frames) && r.frames.length) {
      return withGallery({ content: [{ type: "text", text: ["Done.", money(r)].filter(Boolean).join("\n") }, ...(await frameContent(r.frames))] },
        r.frames.flatMap((f) => frameItems(f)), "Result");
    }
    return { content: [{ type: "text", text: `Done. Result:\n${JSON.stringify(result).slice(0, 4000)}` }] };
  }

  // ---------------------------------------------------------------------------
  // Gallery (MCP Apps): what the inline viewer shows. Hosts that support MCP Apps (claude.ai, the
  // Claude apps, ChatGPT) draw ui://voidless/gallery.html under the tool call and hand it the
  // result's structuredContent.gallery; others just read the text and the inline images.
  // ---------------------------------------------------------------------------
  function mediaKind(url) {
    const m = mimeFromPath(url);
    if (m === "image/gif") return "gif";
    if (m.startsWith("image/")) return "image";
    if (m.startsWith("video/")) return "video";
    if (m.startsWith("audio/")) return "audio";
    return null;
  }
  function mediaItem(key, label, extra = {}) {
    const url = cdnUrl(key);
    const kind = url && mediaKind(url);
    return kind ? { kind, url, label: label || "", ...extra } : null;
  }
  // One frame record -> what to show: an animation plays (its GIF), a rotation set shows every
  // facing, anything else its image.
  function frameItems(frame, assetId) {
    const link = assetId ? `${APP_URL}/asset/${assetId}` : undefined;
    const name = frame.name || frame.type || "frame";
    const images = Array.isArray(frame.images) ? frame.images : [];
    if (frame.type === "animation") {
      // The viewer plays the frames itself (not every animation has a GIF stored); the still is the
      // poster until they load. Capped so a long clip doesn't bloat the result.
      const sequence = images.map(cdnUrl).filter(Boolean).slice(0, 64);
      const item = mediaItem(stillOf(frame) || frame.gif, name, { link, frames: images.length });
      if (item && sequence.length > 1) { item.kind = "animation"; item.sequence = sequence; }
      return item ? [item] : [];
    }
    if (isRotation(frame)) {
      const facings = String(frame.tags || "").split(",").map((t) => t.trim());
      return images.map((k, i) => mediaItem(k, facings[i] || `${name} ${i + 1}`, { link })).filter(Boolean);
    }
    const item = mediaItem(images[0] || frame.gif, name, { link });
    return item ? [item] : [];
  }
  const MAX_GALLERY = 48;
  // Clients that read structuredContent hand the MODEL that object instead of the text content
  // (Claude Code does), so it carries the same text as `summary`: without it the model saw only the
  // gallery and told users "the tool didn't report its cost" and that it had one frame to look at.
  const textOf = (result) => (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const withGallery = (result, items, title) => ({
    ...result,
    structuredContent: { title, summary: textOf(result), gallery: items.filter(Boolean).slice(0, MAX_GALLERY) },
  });

  // Read by clients as the server's standing instructions (MCP `instructions`).
  const INSTRUCTIONS =
    "Every generation tool spends the user's Voidless credits. Make each request once: show the user the result " +
    "(the gallery displays it) and let them decide. Do not call a generation tool again to try for a better result, " +
    "to fix a detail, or because the result is not exactly what you pictured — ask the user first, saying what it " +
    "would cost. Re-run only on a clear failure the tool reports (an error), or when the user asks. " +
    "For a character that will be animated, generate it in the 'idle' pose; 'tpose' is only for rigging. " +
    "To use Voidless images inside HTML, a game or any code you write (artifacts and code sandboxes often cannot " +
    "download from voidless.dev), call get_image_data: it returns the image, or an animation as a sprite strip, as a " +
    "data URI you can paste in. Do not ask the user to download and attach files.";
  const server = new McpServer({ name: "voidless", version: VERSION }, { instructions: INSTRUCTIONS });

  // Tool annotations (MCP ToolAnnotations). Generation tools create something new in the caller's
  // Voidless library and spend credits: none deletes or overwrites (edits append new frames; the
  // source is kept), a repeat call makes another result and bills again, and the effects stay
  // inside the user's own account. Directories such as Claude's require title +
  // readOnlyHint/destructiveHint on every tool.
  function writeTool(title) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  }
  function readTool(title) {
    return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  }
  // Tagging changes labels only (no credits), but replace/remove drop existing tags.
  function tagTool(title) {
    return { title, readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
  }

  const assetId = z.number().int().describe("Asset ID (from list_assets / get_asset or a previous result)");
  const referenceFile = z
    .string()
    .default("")
    .describe(
      "Work from one image instead of the asset's base: an image key from any of your assets (as get_asset " +
        "lists it), or its cdn.voidless.dev URL. Empty = the asset's current base image."
    );
  const frameId = z
    .number()
    .int()
    .optional()
    .describe("Optional: the frame the new frames hang under in the editor (usually the frame referenceFile came from).");

  // ---------------------------------------------------------------------------
  // Reading the library
  // ---------------------------------------------------------------------------

  server.tool(
    "list_assets",
    "List the user's Voidless assets, newest first, to find one to animate, rotate, edit or reuse. For one asset's " +
      "frames, image keys and world height use get_asset with its id. Free and read-only. Returns one line per " +
      "asset (id, type, prompt, tags, frame and animation counts) and the page count.",
    {
      type: z.enum(["image", "sfx", "music", "video", "model"]).optional().describe("Only this asset type. Omit for every type"),
      tag: z.string().optional().describe("Only assets whose tags contain this text, e.g. 'player'. Omit for all"),
      page: z.number().int().min(1).default(1).describe("Page number, from 1 (default 1). The reply says how many pages there are"),
      pageSize: z.number().int().min(1).max(100).default(25).describe("Assets per page, 1-100 (default 25)"),
    },
    readTool("List assets"),
    tool(async ({ type, tag, page, pageSize }) => {
      const q = [];
      if (type) q.push(`filters[$and][0][type]=${type}`);
      if (tag) q.push(`filters[tags][$contains]=${encodeURIComponent(tag)}`);
      q.push("sort=createdAt:desc", `pagination[page]=${page}`, `pagination[pageSize]=${pageSize}`);
      const data = await apiGet(`/assets?${q.join("&")}`);
      const rows = (data.data || []).map((item) => {
        const a = item.attributes || item;
        const frames = (a.meta_data?.frames || []).filter((f) => !f.archived);
        const animations = frames.filter((f) => f.type === "animation").length;
        const kind = a.meta_data?.image_type ? `${a.type}/${a.meta_data.image_type}` : a.type;
        const extra = frames.length ? ` · ${frames.length} frames (${animations} animations)` : "";
        const tags = a.tags ? ` · tags: ${a.tags}` : "";
        return `- ${item.id} · ${kind} · "${String(a.prompt || "").slice(0, 80)}"${tags}${extra}`;
      });
      const p = data.meta?.pagination;
      const footer = p ? `\nPage ${p.page} of ${p.pageCount} (${p.total} assets)` : "";
      const items = (data.data || []).map((item) => {
        const a = item.attributes || item;
        const label = `${item.id} · ${String(a.prompt || a.type || "").slice(0, 40)}`;
        const link = `${APP_URL}/asset/${item.id}`;
        return mediaItem(a.file, label, { link }) || mediaItem(a.meta_data?.thumbnail, label, { link });
      });
      return withGallery({ content: [{ type: "text", text: (rows.join("\n") || "No assets found.") + footer }] }, items, "Your assets");
    })
  );

  // ── image data for HTML ──────────────────────────────────────────────────────────────────
  // Claude's HTML artifacts (and many sandboxes) cannot load images from another site, and an image a
  // tool shows the model cannot be copied out of the conversation into code. So this hands back the
  // picture itself as a small data: URI the client pastes into <img src> or a CSS background. Shrunk to
  // fit a text budget: a 512 PNG as base64 is ~400k characters, far past what a reply can carry.
  const DATA_URI_BUDGET = 60000;

  function decodePng(buf) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }

  // The strip's cells use shrink (box average: keeps pixel art blocky when the factor is whole, smooth art clean otherwise).
  function encodeStrip(frames, cell) {
    const png = new PNG({ width: cell * frames.length, height: cell });
    frames.forEach((f, k) => {
      const s = shrink(f, cell, cell);
      for (let y = 0; y < cell; y++) s.data.copy(png.data, (y * png.width + k * cell) * 4, y * cell * 4, (y + 1) * cell * 4);
    });
    return PNG.sync.write(png, { colorType: 6 });
  }

  // An image given as a library key, a link or base64, as plain base64 for a route that takes only that. Keys and
  // links are loaded with fetchFile, which on the hosted server reaches public addresses only.
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  async function imageBase64(input) {
    const s = String(input || "").trim();
    const named = /^https?:\/\//i.test(s) || /^assets\//.test(s);
    if (!named) return s.replace(/^data:[^,]*,/, "");
    const url = cdnUrl(s);
    let res;
    try {
      res = await fetchFile(url);
    } catch (err) {
      throw new Error(`Could not load ${url}: ${err?.message || err}`);
    }
    if (!res.ok) throw new Error(`Could not load ${url} (${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`${url} is over ${MAX_IMAGE_BYTES / 1048576} MB.`);
    return buf.toString("base64");
  }

  async function fetchPng(key) {
    const url = cdnUrl(key);
    if (!url) throw new Error(`No public file for ${key}.`);
    const res = await fetchFile(url);
    if (!res.ok) throw new Error(`Could not load ${url} (${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.slice(1, 4).toString() !== "PNG") throw new Error(`${url} is not a PNG; use the URL instead.`);
    return decodePng(buf);
  }

  server.tool(
    "get_image_data",
    "An asset's image as a data: URI to put straight into HTML (<img src=…> or a CSS background), for " +
      "sandboxes that cannot load images from another site, such as Claude's HTML artifacts. For an animation " +
      "or rotation frame it returns ONE horizontal sprite strip (all frames side by side, each size×size) plus a " +
      "CSS snippet that plays it. Shrunk to fit a reply (small sizes are fine for sprites; scale them up in CSS " +
      "with image-rendering: pixelated). Free.",
    {
      id: assetId,
      frameId: z.number().int().optional().describe("Frame id from get_asset (an animation, rotation set or edit). Omit for the base image"),
      imageIndex: z.number().int().optional().describe("Only this image of the frame (e.g. one facing of a rotation set) instead of the strip"),
      size: z.number().int().min(16).max(256).default(128).describe("Pixels per image (square). Lowered automatically if the result would be too long"),
    },
    readTool("Get image data"),
    tool(async ({ id, frameId: fid, imageIndex, size }) => {
      const a = await apiGet(`/assets/${id}`);
      const frames = (a.meta_data && a.meta_data.frames) || [];
      let keys;
      let label = "base image";
      if (fid === undefined || fid === null) {
        keys = [a.file];
      } else {
        const f = frames.find((x) => x && x.id === fid) || frames[fid];
        if (!f) throw new Error(`Asset ${id} has no frame ${fid}. Use get_asset for frame ids.`);
        const images = Array.isArray(f.images) ? f.images : [];
        if (!images.length) throw new Error(`Frame ${fid} has no images.`);
        keys = Number.isInteger(imageIndex) ? [images[imageIndex]].filter(Boolean) : images;
        if (!keys.length) throw new Error(`Frame ${fid} has no image ${imageIndex}.`);
        label = `${f.name || f.type || "frame"}${Number.isInteger(imageIndex) ? ` [${imageIndex}]` : ""}`;
      }
      const decoded = await Promise.all(keys.slice(0, 64).map(fetchPng));
      let cell = Math.min(size, Math.max(...decoded.map((d) => Math.max(d.width, d.height))));
      let png = encodeStrip(decoded, cell);
      while (png.length * 4 / 3 > DATA_URI_BUDGET && cell > 16) {
        cell = Math.max(16, Math.floor(cell * 0.75));
        png = encodeStrip(decoded, cell);
      }
      const uri = `data:image/png;base64,${png.toString("base64")}`;
      const n = decoded.length;
      const lines = [
        n === 1
          ? `Asset ${id} ${label}: ${cell}×${cell} PNG as a data URI (${uri.length} characters).`
          : `Asset ${id} ${label}: a sprite strip of ${n} frames, each ${cell}×${cell}, total ${cell * n}×${cell} (${uri.length} characters).`,
        n > 1
          ? `Play it with CSS: width:${cell}px;height:${cell}px;background:url(<the URI>) 0 0/auto ${cell}px;` +
            `animation:play ${(n / 8).toFixed(2)}s steps(${n}) infinite; @keyframes play{to{background-position:-${cell * n}px 0}}` +
            " (scale with transform:scale(N) and image-rendering:pixelated)."
          : "Use it as <img src=\"<the URI>\" style=\"image-rendering:pixelated\"> or a CSS background.",
        "",
        uri,
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    })
  );

  server.tool(
    "check_generation",
    "Get the result of a generation that was still running when its tool returned (the tool said " +
      "'Still generating' and gave a job). Call it about a minute later; if it is still running, wait and " +
      "call again. Never re-run the original tool instead: that makes and charges a second one. Free.",
    { job: z.string().min(8).max(100).describe("The job from the 'Still generating' message") },
    readTool("Check generation"),
    tool(async ({ job }) => {
      let st;
      try {
        st = await apiGet(`/generate/job/${encodeURIComponent(job)}`);
      } catch (err) {
        if (/\(404\)/.test(String(err.message))) {
          // Not a failure: the server has no record of the key, which says nothing about the job.
          return { content: [{ type: "text", text: `The server has no record of job ${job}. That does NOT mean it ` +
            "failed: it may well have finished and been charged. Before running anything again, look for the " +
            "result with list_assets (newest first) or get_asset on the asset it was for, and ask the user " +
            "before re-running the tool." }] };
        }
        throw err;
      }
      if (st.status === "running") {
        const where = st.step ? `${st.step}, about ${Math.round((Number(st.fraction) || 0) * 100)}% — ` : "";
        return { content: [{ type: "text", text: `Still running: ${where}${st.seconds}s so far. Check again in about a minute.` }] };
      }
      if (st.status === "failed") {
        const msg = st.result?.error?.message || st.result?.message || `HTTP ${st.httpStatus}`;
        return { isError: true, content: [{ type: "text", text: `The generation failed: ${msg}` }] };
      }
      // Finished before a server restart, with only a summary kept: point at the asset.
      if (st.result && st.result.restored) return { content: [{ type: "text", text: restoredText(st.result) }] };
      return storedResult(job, st.result);
    })
  );

  server.tool(
    "get_asset",
    "Show one asset in full: type, prompt, tags, base image, and every frame (animations, 8-way rotations, edits, " +
      "layers) with its id, name, facings and image keys. Use it after list_assets or a generation, before any tool " +
      "that takes a frame id (frameIndex, items, frameId) or an image key (referenceFile, end_frame); keys download " +
      "at full size from https://cdn.voidless.dev/<key>, or as a data URI via get_image_data. Free and read-only. Also " +
      "returns the world height and each frame's sprite_scale: size the asset in a game from these, never by eye.",
    {
      id: assetId,
      frameId: z.number().int().optional().describe("Show only this frame, with every image key (long clips otherwise list just their first and last). Omit for the whole asset"),
      preview: z.boolean().default(true).describe("Include the base image (or the frame's still) inline (default true). false = text only"),
    },
    readTool("Get asset"),
    tool(async ({ id, frameId, preview }) => {
      const a = await apiGet(`/assets/${id}`);
      const meta = a.meta_data || {};
      const frames = (meta.frames || []).filter((f) => !f.archived);
      if (frameId !== undefined) {
        const frame = frames.find((f) => f.id === frameId);
        if (!frame) throw new Error(`Asset ${id} has no frame ${frameId}. Use get_asset ${id} for its frame ids.`);
        const content = [{ type: "text", text: `Asset ${a.id} · frame ${frame.id}:\n${frameLine(frame, { allKeys: true })}` }];
        if (preview) {
          const image = await inlineImage(stillOf(frame));
          if (image) content.push(image);
        }
        return { content };
      }
      const lines = [
        `Asset ${a.id} · ${a.type}${meta.image_type ? "/" + meta.image_type : ""} · ${APP_URL}/asset/${a.id}`,
        a.prompt ? `Prompt: ${a.prompt}` : null,
        `Tags: ${a.tags || "(none)"}`,
        meta.size ? `Size: ${meta.size}px · ${meta.dimension || ""} · style ${meta.style || "-"} · facing ${meta.facing || "-"}` : null,
        worldText(meta, frames),
        a.file ? `Base image: ${a.file}` : null,
        tilesetText(meta.tileset),
        meta.rigged_file || meta.rigged_glb ? modelAnimationsText(meta.animations) : null,
        Array.isArray(meta.video_extensions) && meta.video_extensions.length
          ? `Video extensions: ${meta.video_extensions.map((v) => v.file).join(", ")}`
          : null,
        frames.length ? `Frames (${frames.length}):\n${frames.map(frameLine).join("\n")}` : "No frames yet.",
      ].filter(Boolean);
      const content = [{ type: "text", text: lines.join("\n") }];
      if (preview) {
        const image = await inlineImage(a.file);
        if (image) content.push(image);
      }
      const link = `${APP_URL}/asset/${a.id}`;
      const items = [mediaItem(a.file, a.prompt ? a.prompt.slice(0, 60) : `Asset ${a.id}`, { link }), ...frames.flatMap((f) => frameItems(f, a.id))];
      return withGallery({ content }, items, `Asset ${a.id}`);
    })
  );

  server.resource(
    "monarch-options",
    "voidless://monarch/options",
    {
      description: "Full Voidless Monarch (model 'free') options reference for generate_image's free field.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: "voidless://monarch/options",
          mimeType: "text/markdown",
          text: monarchOptionsText(),
        },
      ],
    })
  );

  server.tool(
    "get_monarch_options",
    "Get the full Voidless Monarch (generate_image model 'free') options reference — kinds, 2D/3D modes, " +
      "animations, directions, styles, palettes, species, morph hybrids and canvas rules. Pass an optional " +
      "kind to narrow the guide. Free and read-only.",
    {
      kind: z.enum(FREE_KINDS).optional().describe("Optional Monarch kind to filter the reference"),
    },
    readTool("Get Monarch options"),
    async ({ kind }) => ({
      content: [{ type: "text", text: monarchOptionsText(kind) }],
    })
  );

  server.tool(
    "get_animation_presets",
    "List the animation-set presets (platformer-character, topdown-walk/run/dash/attack/idle) with the " +
      "actions each one makes, and the current price of an animation set. Free.",
    {},
    readTool("Get animation presets"),
    tool(async () => {
      const data = await apiGet("/generate/multi-animation/presets");
      const presets = (data.presets || []).map((p) => `- ${p.key} (${p.label}): ${p.actions.join(", ")}`);
      return { content: [{ type: "text", text: `Presets:\n${presets.join("\n")}\n\n${animationPriceText(data)}` }] };
    })
  );

  server.tool(
    "list_styles",
    "List the user's saved styles: the art styles Voidless saved from style images they generated with (in the app " +
      "or with generate_image's styleImage), newest first. Pass a style's id as generate_image's styleId to draw " +
      "in it again, as picking it in the app does (styles are Voidless+ only). Free and read-only.",
    {
      page: z.number().int().min(1).default(1).describe("Page number, from 1 (default 1)"),
      pageSize: z.number().int().min(1).max(50).default(20).describe("Styles per page, 1-50 (default 20)"),
    },
    readTool("List saved styles"),
    tool(async ({ page, pageSize }) => {
      const data = await apiGet(`/styles?sort=createdAt:desc&pagination[page]=${page}&pagination[pageSize]=${pageSize}`);
      const styles = (data.data || []).map((item) => ({ id: item.id, ...(item.attributes || item) }));
      const rows = styles.map((s) => {
        const words = String(s.prompt || "").replace(/\s+/g, " ").trim();
        const url = cdnUrl(s.file);
        return `- ${s.id} · "${words.length > 140 ? `${words.slice(0, 140)}…` : words || "(no description yet)"}"` +
          (url ? ` · ${url}` : "");
      });
      const p = data.meta?.pagination;
      const footer = p ? `\nPage ${p.page} of ${p.pageCount} (${p.total} styles)` : "";
      const text = styles.length
        ? `Saved styles (generate_image styleId):\n${rows.join("\n")}${footer}`
        : "No saved styles yet. One is saved the first time an image is generated with a style image.";
      const items = styles.map((s) => mediaItem(s.file, `Style ${s.id}`));
      return withGallery({ content: [{ type: "text", text }] }, items, "Saved styles");
    })
  );

  // ---------------------------------------------------------------------------
  // Tagging
  // ---------------------------------------------------------------------------

  const tagList = z
    .array(z.string().min(1).max(40))
    .min(1)
    .describe("Tags, e.g. ['player', 'level-1']. Case-insensitive duplicates are merged");
  const tagMode = z
    .enum(["add", "remove", "replace"])
    .default("add")
    .describe("add = keep existing tags and add these, remove = drop these, replace = set exactly these");

  function applyTags(current, tags, mode) {
    const existing = String(current || "").split(",").map((t) => t.trim()).filter(Boolean);
    const lower = new Set(tags.map((t) => t.toLowerCase()));
    const merged = mode === "replace" ? tags : mode === "remove" ? existing.filter((t) => !lower.has(t.toLowerCase())) : [...existing, ...tags];
    // Same rule as the server's normalizeTags: case-insensitive duplicates keep the first spelling.
    const seen = new Map();
    for (const t of merged) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    return [...seen.values()];
  }

  server.tool(
    "tag_asset",
    "Add, remove or replace the tags on one asset, so it can be found again with list_assets(tag). To tag a single " +
      "clip or edit inside an asset use tag_frame instead. Free; only the tags change, but mode 'replace' or 'remove' " +
      "drops existing tags, and repeating a call gives the same result. Returns the asset's full tag list after the change.",
    { id: assetId, tags: tagList, mode: tagMode },
    tagTool("Tag asset"),
    tool(async ({ id, tags, mode }) => {
      const asset = await apiGet(`/assets/${id}`);
      const next = applyTags(asset.tags, tags, mode).join(",");
      const data = await apiPut(`/assets/${id}`, { data: { tags: next } });
      const saved = (data.data?.attributes || data.data || data).tags ?? next;
      return { content: [{ type: "text", text: `Asset ${id} tags: ${saved || "(none)"}` }] };
    })
  );

  server.tool(
    "tag_frame",
    "Add, remove or replace the tags on one frame of an image asset (an animation, edit or part), e.g. " +
      "to mark which clip is 'idle' or 'final'. 8-way rotation frames cannot be tagged: their tags are the " +
      "facings the animation presets rely on. Free.",
    {
      id: assetId,
      frameIndex: z.number().int().describe("Frame id from get_asset"),
      tags: tagList,
      mode: tagMode,
    },
    tagTool("Tag frame"),
    tool(async ({ id, frameIndex, tags, mode }) => {
      const asset = await apiGet(`/assets/${id}`);
      const frame = (asset.meta_data?.frames || []).find((f) => f.id === frameIndex && !f.archived);
      if (!frame) throw new Error(`Asset ${id} has no frame ${frameIndex}. Use get_asset ${id} for its frame ids.`);
      if (isRotation(frame)) {
        throw new Error(`Frame ${frameIndex} is an 8-way rotation: its tags are its facings, which animation presets read. Tag the asset instead.`);
      }
      if (!frame.images?.length) throw new Error(`Frame ${frameIndex} has no images to locate it by.`);
      const next = applyTags(frame.tags, tags, mode).join(",");
      // The server finds the frame by one of its image files, which stays stable across reindexing.
      const data = await apiPut(`/assets/${id}/frame-tags`, { referenceFile: frame.images[0], tags: next });
      return { content: [{ type: "text", text: `Frame ${frameIndex} of asset ${id} tags: ${data.tags || "(none)"}` }] };
    })
  );

  // ---------------------------------------------------------------------------
  // Images
  // ---------------------------------------------------------------------------

  server.tool(
    "generate_image",
    "Generate a game sprite/asset image. " +
      "Infer every field from the request: art STYLE, colour PALETTE, " +
      "asset TYPE, output SIZE and PERSPECTIVE; for characters also facing/pose/bodyType. Leave model out unless the user names one: " +
      "the server then picks by size (flux2-klein, 1 credit, up to 64 px; gpt-image-2.5, 3 credits, from 96 px). Costs by model: flux2-klein 1, " +
      "voidless-image 1, gpt-image-2.5 3, gpt-image-2.6 10 credits (a reference image makes it " +
      "2 and uses flux2-klein). ASSET SHEETS: type 'artwork' + model 'gpt-image-2.6' + size 2048 (20 credits) or '4k' " +
      "(30 credits) draws one big picture holding a whole matching set (e.g. 'nine fantasy RPG items in a grid, clear space " +
      "between them, plain light background') at full resolution; cut it into one asset per item with extract_parts " +
      "save_as 'assets' (each cut-out a 1024 sprite). Call it once per request and " +
      "show the result; ask the user before generating again (each call spends credits). Every image is drawn in " +
      "exactly one of Voidless's fixed style presets, and the result says which one was used and why. " +
      `Model 'free' is Voidless Monarch (free), not AI: procedural pixel art drawn by code (free.kind: ${FREE_KINDS.join(", ")}), instant, 0 credits; ` +
      "use it only when the user asks for free or procedural pixel art or a quick placeholder, never by default (options in `free`).",
    {
      prompt: z
        .string()
        .max(1000)
        .describe(
          "The subject (max 300 chars; an asset sheet, type 'artwork' at size 2048 or '4k', up to 1000 so each item " +
            "and its view can be named). Prefer the style/palette fields; if style is empty, a style the prompt names " +
            "(e.g. 'watercolour frost mage', 'a cel-shaded golem') picks that preset and those words are taken out of the " +
            "prompt, so the preset's own style words are the only ones the model sees."
        ),
      model: z
        .enum(["flux2-klein", "gpt-image-2.5", "gpt-image-2.6", "voidless-image", "free"])
        .optional()
        .describe(
          "Only when the user names a model. Left out, the server picks by size: flux2-klein up to 64 px, gpt-image-2.5 from 96 px. " +
            "'voidless-image' = Voidless Image (1 credit, Voidless cloud GPUs). " +
            "'free' = Voidless Monarch (free): procedural pixel art drawn by code, 0 credits, only when the user asks for free or procedural art."
        ),
      type: z
        .enum(["object", "character", "character portrait", "artwork", "tileset", "ui"])
        .describe(
          "'character' = full-body sprite (uses facing/pose/bodyType); 'character portrait' = headshot; 'object' = props " +
            "and items; 'artwork' = scenes/backgrounds; 'tileset' = a terrain tile sheet (always GPT-Image, see " +
            "tilesetKind; below 512 it is drawn at 512 and pixelated); 'ui' = interface pieces (see uiMode)."
        ),
      dimension: z.enum(["2d", "top down", "isometric"]).default("2d").describe("'2d' = side view, 'top down' = overhead, 'isometric' = 2.5D"),
      size: sizeSchema(...MONARCH_ONLY_SIZES, ...PIXEL_SIZES, TILESET_SHEET_SIZE, 512, 768, 1024, 2048, "4k")
        .default(512)
        .describe(
          "Output px. With model 'free' (Voidless Monarch), 16, 24, 32, 48 or 64 is the level of detail for every 2D kind (a character 16, 24 or 32: a 48 or a 64 is drawn at 32): drawn at that size, more detail the bigger (16 and 24 are model 'free' only). " +
            "32, 48, 64, 96, 128, 192, 256 and 384 give pixel art; 512 for every other style; 768 for a sharper smooth sprite (drawn at 1024, stored at 768); 1024 for high-res (Voidless+ only, as are 2048 and '4k'). " +
            "144 is ONLY for type 'tileset' with tilesetKind 'platformer' (the side-view 3x3 sheet): nine 48 px pixel-art tiles (96 gives 32 px tiles, 192 gives 64 px). 2048 and '4k' are " +
            "ASSET-SHEET sizes, only for type 'artwork' with model 'gpt-image-2.6' in a smooth (not pixel) style: 2048 = " +
            "2048x2048 (aspect '16:9': 2560x1440), '4k' = 2880x2880 (aspect '16:9': 3840x2160), kept at that size. For a " +
            "set of matching assets to cut apart with extract_parts save_as 'assets'."
        ),
      style: z
        .string()
        .default("")
        .describe(
          "Style preset: pixel-art, cartoon, cel-shading, flat, hand-drawn, paper-cutout, comic-book, anime, watercolor, " +
            "low-poly, 3d-render, claymation, photorealistic, voxel. Always ends up as one of these: another value is " +
            "mapped to the nearest preset ('watercolour', '8-bit', 'realistic'), or the default if none fits. Empty = the " +
            "preset the prompt names, at 512/1024 for non-pixel styles (at 32-384 the result is pixel art); otherwise " +
            "pixel art below 512, cartoon at 512/1024."
        ),
      palette: paletteEnum()
        .default("none")
        .describe(
          "Colour-scheme preset, independent of style. 'none' = the palette the prompt names (e.g. 'in a neon palette', " +
            "'endesga 32 knight', 'greyscale'), else the style's own colours. " + PALETTE_TEXT + " Pixel art (32-384 px, " +
            "or a pixel style) is held to a named palette's exact colours (the ones the art uses most, up to 32; nes 16 " +
            "of its 55), black-and-white to 5 greys and sepia to 8; the other moods cap the colours (12-16). Edits, " +
            "rotations and animations of the asset keep its palette. There is no colour-count setting: Voidless picks it by size."
        ),
      facing: z.enum(["forward", "right"]).default("forward").describe(
        "Characters in '2d' or 'isometric': front view or side profile. Side profiles rotate best. Not used for " +
          "dimension 'top down' (drawn from above whatever the facing), where it is left out"
      ),
      pose: z
        .enum(["idle", "tpose"])
        .default("idle")
        .describe(
          "Characters, front or side view: 'idle' = relaxed stance with the arms down — the default, for animation " +
            "sets, rotations and almost everything. 'tpose' = arms held straight out — ONLY when the user asks for a " +
            "T-pose (e.g. to rig the character in the skeleton editor). Not used for dimension 'top down', where it is left out."
        ),
      bodyType: z.enum(["humanoid", "quadruped"]).default("humanoid").describe("Characters: body plan"),
      tilesetKind: z
        .enum(["platformer", "blob17", "wang"])
        .optional()
        .describe(
          "type 'tileset' only: 'platformer' = side-view 3x3 ground sheet (default for 2d); 'wang' = top-down two-terrain " +
            "4x5 auto-tile sheet in the free Tileset Generator's layout (default for top down; name both terrains, e.g. " +
            "'a cobblestone path in grass'), every edge matched so any arrangement tiles seamlessly; 'blob17' = top-down " +
            "17-piece sheet of one terrain on transparent. Top-down sheets have 256 px tiles; a pixel size returns pixel tiles at that size (up to 256)"
        ),
      aspect: z
        .enum(["1:1", "16:9"])
        .default("1:1")
        .describe("type 'artwork' at size 512, 1024, 2048 or '4k' only: '16:9' for a backdrop, scene or game background (1344x756 at 1024, 672x378 at 512; pixel-art styles come out on a 4 px grid, 672x376 at 512; 2560x1440 at 2048, 3840x2160 at '4k'). Smaller sizes, Retro Diffusion and everything that is not artwork are always 1:1"),
      uiMode: z
        .enum(["graphic", "title", "text"])
        .default("graphic")
        .describe("type 'ui' only: 'graphic' = button/panel/HUD piece, 'title' = game-title wordmark spelling the prompt, 'text' = plain label spelling the prompt"),
      seed: z.number().int().min(0).default(0).describe("RNG seed (0 = random)"),
      referenceImage: z.string().default("").describe("Voidless+ only. Optional raw base64 image (no data: prefix) to base the result on. With model 'free' (any plan, 0 credits): a picture Monarch reads and draws its own pixel art or voxel model of (an https URL or data: URI also works there)"),
      styleImage: z
        .string()
        .default("")
        .describe(
          "Voidless+ only. Optional image whose art style to copy: an image key from one of your assets (get_asset lists them, e.g. " +
            "assets/64/images/<id>.png) or its cdn.voidless.dev URL. The server loads it at full resolution. Prefer " +
            "this (or styleAssetId) over base64: get_image_data only returns a small thumbnail. With gpt-image-2.6 " +
            "the picture itself is shown to the model; other models get a description of its style"
        ),
      styleAssetId: z
        .number()
        .int()
        .optional()
        .describe("Voidless+ only. Optional: the id of one of your image assets whose art style to copy (its main image, full resolution). Same as passing its image key as styleImage"),
      styleId: z
        .number()
        .int()
        .optional()
        .describe("Voidless+ only. Optional: one of your saved styles (list_styles gives their ids), the same as picking it in the app. Leave styleImage and styleAssetId empty with it"),
      free: freeOptions,
    },
    writeTool("Generate image"),
    tool(async ({ facing, pose, bodyType, palette: paletteIn, uiMode, tilesetKind, aspect, styleAssetId, styleId, free, ...rest }) => {
      const palette = paletteIdOf(paletteIn);
      // Model "free": drawn by code before anything is checked or sent, so no credits and no API call.
      if (rest.model === "free") {
        // A named palette means the same colours on Monarch: it is free.palette unless that is set.
        if (NAMED_PALETTES.includes(palette) && !(free && free.palette)) free = { ...(free || {}), palette };
        if (!server.voidlessFreeImage) {
          throw new Error(
            "Model 'free' (Voidless Monarch: procedural pixel art, 0 credits) is drawn by the hosted Voidless server, which could not be " +
              "reached. Check the connection, or use the connector at https://mcp.voidless.dev/mcp."
          );
        }
        // A reference image with model free (Dec 1 2026): Monarch reads the picture and draws its own version (free for everyone).
        const image = pictureOf(rest.referenceImage);
        return server.voidlessFreeImage({ prompt: rest.prompt, model: "free", type: rest.type, dimension: rest.dimension, size: rest.size, seed: rest.seed, ...(image ? { image } : {}), free });
      }
      if (free && Object.keys(free).length) throw new Error("free holds the options of model 'free'. Set model to 'free', or leave free out.");
      if (MONARCH_ONLY_SIZES.includes(rest.size)) {
        throw new Error(`size ${rest.size} is a level of detail of model 'free' (Voidless Monarch) only; the other models start at 32.`);
      }
      const sheetSized = rest.size === 2048 || rest.size === "4k";
      if (String(rest.prompt || "").length > promptLimit(rest.type, rest.size)) {
        throw new Error(
          `prompt is ${String(rest.prompt).length} characters; the limit is 300 (1000 for an asset sheet: type 'artwork' ` +
            "at size 2048 or '4k'). For a whole set drawn in the game's camera view, use generate_asset_set."
        );
      }
      if (sheetSized) {
        if (rest.type !== "artwork" || rest.model !== "gpt-image-2.6") {
          throw new Error(
            `size ${rest.size} is an asset-sheet size: only for type 'artwork' with model 'gpt-image-2.6'. ` +
              "Use 512, 768 or 1024 otherwise."
          );
        }
        if (rest.size === "4k") rest.size = 3840;
      }
      const wide = rest.type === "artwork" && aspect === "16:9" ? "16:9" : "1:1";
      const tileset = rest.type === "tileset";
      if (rest.size === TILESET_SHEET_SIZE) {
        const topDown = tilesetKind ? tilesetKind !== "platformer" : rest.dimension === "top down";
        if (!tileset || topDown) {
          throw new Error(
            "size 144 is only for type 'tileset' with tilesetKind 'platformer' (dimension '2d'): a 3x3 sheet of " +
              "48 px tiles. Use 96, 128 or 192 otherwise."
          );
        }
      }
      // Tilesets are GPT-Image only (the server enforces it too); the kind rides in options.mode.
      if (tileset) rest.model = "gpt-image-2.5";
      // options.mode is the tileset layout or the UI mode, and empty for every other type, as the app sends it.
      const mode = tileset ? tilesetKind || "" : rest.type === "ui" ? uiMode : "";
      // A top-down character is drawn from above: facing and pose don't apply and are not sent (the server
      // would otherwise store a "right" the picture doesn't have).
      const framing = rest.dimension === "top down" ? {} : { facing, pose };
      // A saved style is its own words: the server reads them from styleId when no style text comes with it.
      if (Number.isInteger(styleId)) rest.style = "";
      const body = {
        ...rest, palette: [], options: { ...framing, bodyType, palette, mode, aspect: wide },
        ...styleRef(rest.styleImage, styleAssetId),
        ...(Number.isInteger(styleId) ? { styleId } : {}),
      };
      return imageResult(await apiPost("/generate/image", body));
    })
  );

  server.tool(
    "edit_image",
    "Change an existing image asset with a written instruction (recolour it, add a hat, fix a detail); the edit " +
      "is added to that asset as a new frame and the original stays. For a new picture use generate_image; for a " +
      "pixel version at another size use resize_sprite. 5 credits on every call (each call makes and bills another " +
      "edit; refunded if it fails); a slow run returns a job for check_generation. Returns the new frame's id and " +
      "image key, which referenceFile on rotate_sprite, animate_sprite or another edit_image call takes.",
    {
      id: assetId,
      prompt: z.string().describe("The change to make, as one instruction, e.g. 'make the cloak dark red' or 'give him a straw hat'. Unmentioned parts are kept"),
      referenceFile,
      frameId,
      images: z.array(z.string()).max(4).default([]).describe("Optional extra reference images: image keys from any of your assets (get_asset lists them), or their cdn.voidless.dev URLs. Other links are refused: upload the picture first"),
      remove_bg: z.boolean().default(true).describe("Remove the background from the result, as the app's editor does. Set false for artwork or a scene that should keep its background"),
      model: z.enum(["p-image", "gpt-image-2.5", "flux2-klein", "voidless-image"]).default("p-image").describe(
        "The edit model, as the app's Edits setting offers: p-image (default, 5 credits), gpt-image-2.5 (5), " +
          "flux2-klein (5), or voidless-image (1 credit, Voidless cloud GPUs). Only when the user names one"
      ),
    },
    writeTool("Edit image"),
    tool(async (args) => framesResult(await apiPost("/generate/image-edit", args), args.id, "Edit"))
  );

  server.tool(
    "make_normal_map",
    "Make a normal map for an image asset, for 2D lights in a game engine: which way each pixel faces, so a " +
      "moving light shades it. The shape comes from a depth model, the drawn detail from the picture. PNG at the " +
      "picture's own size, OpenGL style (green = up: Godot and Unity read it as is; flip green for Unreal). " +
      "Pass frameId (from get_asset) for an edit, or an animation (one map per frame); leave it out for the " +
      "image itself. Free.",
    {
      id: assetId,
      frameId: z
        .number()
        .int()
        .optional()
        .describe("Optional: the frame (an edit or an animation, from get_asset) to make it for. Empty = the image itself."),
    },
    writeTool("Make normal map"),
    tool(async ({ id, frameId: fid }) => {
      const data = await apiPost("/generate/normal-map", { id, ...(fid === undefined ? {} : { frameId: fid }) });
      const keys = data.maps?.normals || (data.maps?.normal ? [data.maps.normal] : []);
      const content = [
        {
          type: "text",
          text:
            `Normal map${keys.length > 1 ? `s (${keys.length}, one per frame)` : ""} saved on asset ${id} ` +
            `(${APP_URL}/asset/${id}):\n` + keys.map((k) => `${CDN_URL}/${k}`).join("\n"),
        },
      ];
      const image = keys.length ? await inlineImage(keys[0]) : null;
      if (image) content.push(image);
      return { content, structuredContent: { summary: content[0].text } };
    })
  );

  server.tool(
    "make_glow_map",
    "Make a glow map from an edit that switched lights on (or made a night version with lights glowing): the " +
      "light the edit added over the picture it came from, on transparency, for an additive or emissive layer in " +
      "a game. Same size as the picture. Pass the edit's frameId (from get_asset). Free.",
    {
      id: assetId,
      frameId: z.number().int().describe("The edit (a frame from get_asset) whose light to keep"),
    },
    writeTool("Make glow map"),
    tool(async ({ id, frameId: fid }) => {
      const data = await apiPost("/generate/glow-map", { id, frameId: fid });
      const keys = data.maps?.glows || (data.maps?.glow ? [data.maps.glow] : []);
      const content = [
        {
          type: "text",
          text: `Glow map${keys.length > 1 ? `s (${keys.length})` : ""} saved on asset ${id} (${APP_URL}/asset/${id}):\n` +
            keys.map((k) => `${CDN_URL}/${k}`).join("\n"),
        },
      ];
      const image = keys.length ? await inlineImage(keys[0]) : null;
      if (image) content.push(image);
      return { content, structuredContent: { summary: content[0].text } };
    })
  );

  server.tool(
    "rotate_sprite",
    "Turn a sprite into an 8-way set (front, back, sides and diagonals) in one pass. The result is a " +
      "'rotations - 8-way' frame whose facings line up with its images; pass those to generate_animation_set " +
      "to animate each direction. Works best from a side-profile sprite. 20 credits (or 1 credit with model 'voidless-image').",
    {
      id: assetId,
      referenceFile,
      frameId,
      model: z.enum(["gpt-image-2.5", "voidless-image"]).default("gpt-image-2.5").describe(
        "Rotation model: gpt-image-2.5 (default, 20 credits) or voidless-image (1 credit, Voidless cloud GPUs)"
      ),
    },
    writeTool("Rotate sprite (8-way)"),
    tool(async (args) => framesResult(await apiPost("/generate/image-rotations", args), args.id, "8-way rotation"))
  );

  server.tool(
    "extract_parts",
    "Cut an image into its separate pieces. Two uses: (1) a sheet of game items (characters, props, trees...) " +
      "into one NEW asset per item (the default, save_as 'assets'): each item at its own proportions, framed on " +
      "a square at the sheet's size (1024 for a 2048/4k asset sheet from generate_image, cut from the " +
      "full-resolution sheet) " +
      "like a generated sprite (filling the frame), named after the item, a character or an object, in the " +
      "sheet's projects and style. " +
      "Those are generated images like any other: rotate_sprite, animate_sprite, generate_animation_set and " +
      "resize_sprite all take them; (2) a character sprite into body parts (head, torso, arms, legs...) as " +
      "'layer' frames on that asset, for rigging or cut-out animation: pass save_as 'frames'. 50 credits either " +
      "way. Frames: call get_asset afterwards for their ids.",
    {
      id: assetId,
      prompt: z.string().default("").describe("Optional: which parts to cut out. Empty = every separate item (assets) or the standard rig parts (frames)"),
      save_as: z.enum(["assets", "frames"]).default("assets")
        .describe("assets = each piece saved as its own new asset (default); frames = body-part layer frames on this asset, for rigging"),
      asset_type: z.enum(["auto", "character", "object"]).default("auto")
        .describe("save_as 'assets' only: the new assets' type. auto = character when the item's name is one (hero, golem, slime, wolf...), else object"),
      referenceFile,
      frameId,
    },
    writeTool("Extract sprite parts"),
    tool(async (args) => {
      const data = await apiPost("/generate/image-parts", args);
      return partsResult(args.save_as === "assets" ? { ...data, assets: Array.isArray(data.assets) ? data.assets : [] } : data, args.id);
    })
  );

  // Asset sets (docs/features/asset-sets.md): sheets drawn in the game's camera view, cut, tagged and checked.
  const assetSetItem = z.object({
    name: z.string().min(1).max(80).describe("What it is, e.g. 'knight', 'ice golem', 'treasure chest'"),
    kind: z.enum(["character", "object", "tile"]).optional()
      .describe("character (rotated and animated), object (a prop) or tile. Omitted: guessed from the name"),
    body: z.enum(["humanoid", "quadruped", "blob", "flying"]).optional()
      .describe("Characters: body plan (a wolf is quadruped, a slime blob, a bat flying). Omitted: guessed"),
    notes: z.string().max(240).optional().describe("Optional details: colours, outfit, what it holds"),
    shape: z.enum(["tall", "wide", "square"]).optional().describe("Optional: how it fits a cell (a tree is tall, a cart wide). Omitted: guessed"),
    size: z.number().min(0.05).max(50).optional()
      .describe("Its height in the game world, as a multiple of the set's reference character (the hero = 1): a boss golem 2.5, a slime 0.5, a door 1.2. Wins over the height the sheet draws (sheets often draw a boss barely bigger than the hero). Give it whenever relative size matters"),
    reference: z.boolean().optional().describe("This item is the set's unit of height (default: the first humanoid character)"),
  });
  async function assetSetResult(data, label) {
    const content = [{ type: "text", text: assetSetText(data, APP_URL) }];
    for (const p of (data.pieces || []).slice(0, MAX_INLINE_IMAGES)) {
      const image = await inlineImage(p.file);
      if (image) content.push(image);
    }
    const items = [
      ...(data.pieces || []).map((p) => mediaItem(p.file, `#${p.asset_id} ${p.name}${p.ok === false ? " (view check failed)" : ""}`, { link: `${APP_URL}/asset/${p.asset_id}` })),
      ...(data.sheets || []).map((s) => mediaItem(s.file, `Sheet #${s.asset_id}`, { link: `${APP_URL}/asset/${s.asset_id}` })),
    ];
    return withGallery({ content }, items, label);
  }

  server.tool(
    "generate_asset_set",
    "Make a whole matching game art set in the game's CAMERA VIEW: characters, props and tiles drawn on 2048 " +
      "GPT-Image 2.6 sheets, cut into one asset per item, each tagged with the view's dimension and facing so " +
      "rotate_sprite and the animation tools use the right angle. view: 'platformer' (side profile facing right, eye " +
      "level), 'topdown' (classic RPG, ~45° camera, characters head-on and symmetrical), 'topdown-overhead' (straight " +
      "down), 'isometric'. Items are planned onto sheets (about 3-4 characters, 4-6 objects or 3 tall props a sheet; " +
      "the first sheet, or style_asset_id, is the style every later sheet copies at full resolution). Cost: 20 a " +
      "sheet + 10 a cut; pass estimate_only to see the plan and price first. Every piece gets a free view check " +
      "(head-on for top-down, a profile for platformer) and failures are reported with a redraw offer; nothing else " +
      "is spent (no rotations or animations). Voidless+ only. Returns set_id: add_to_asset_set adds to it later. " +
      "Every piece gets a world_height in heights of the set's reference character (the first humanoid, or the item " +
      "marked reference), measured on the sheet before the cut-outs are reframed, or the item's own `size` when given. " +
      "In a game, size every piece from world_height and the export's scale data (export_godot_spriteframes with " +
      "asset_id), never by guessing from the image size: all cut-outs are framed to the same pixel height.",
    {
      view: z.enum(["platformer", "topdown", "topdown-overhead", "isometric"]).describe("The game's camera view"),
      items: z.array(assetSetItem).min(1).max(24).describe("Everything the set needs, e.g. [{name:'knight'}, {name:'frost wolf', body:'quadruped'}]"),
      style: z.string().default("cartoon").describe("Style preset (smooth styles: cartoon, cel-shading, flat, hand-drawn, anime, watercolor, comic-book, 3d-render, ...). Not pixel art: resize_sprite the pieces afterwards"),
      style_words: z.string().max(300).optional().describe("Optional extra style words for every sheet, e.g. 'muted colours, matte shading, medium outlines'"),
      palette: paletteEnum().default("none").describe(`Colour palette for every sheet. ${PALETTE_TEXT}`),
      style_asset_id: z.number().int().optional().describe("Optional: an existing sheet (or any image asset) whose style the whole set copies, at full resolution"),
      estimate_only: z.boolean().default(false).describe("true = only the sheet plan and the price; nothing is drawn or charged"),
    },
    writeTool("Generate asset set"),
    tool(async (args) => assetSetResult(await apiPost("/generate/asset-set", { ...args, palette: paletteIdOf(args.palette) }), "Asset set"))
  );

  server.tool(
    "add_to_asset_set",
    "Add new pieces to an existing asset set from generate_asset_set, drawn in the same view, style preset, style " +
      "words, palette and style sheet, or (redraw_failed) redraw the pieces that failed their view check or were " +
      "not cut out. For a new set in another view or style use generate_asset_set; for one loose image, generate_image. " +
      "Voidless+ only; 20 credits a sheet + 10 a cut on every call (estimate_only shows the plan and price free), and " +
      "a long run returns a job for check_generation. Returns each new piece's asset ID, tags and world_height (in the " +
      "set's reference-character heights: give `size` on items whose size matters) and a redraw offer for any failures.",
    {
      set_id: z.number().int().describe("The set's id: generate_asset_set's set_id, which is its first sheet's asset id"),
      items: z
        .array(assetSetItem)
        .max(24)
        .default([])
        .describe("New items for the set, 0-24, same shape as generate_asset_set's items. May be empty when redraw_failed is true"),
      redraw_failed: z
        .boolean()
        .default(false)
        .describe("true = also redraw, on a small sheet in the set's style, the pieces that failed the view check or went missing (default false)"),
      estimate_only: z.boolean().default(false).describe("true = return only the sheet plan and the price; nothing is drawn or charged (default false)"),
    },
    writeTool("Add to asset set"),
    tool(async (args) => assetSetResult(await apiPost("/generate/asset-set", args), "Asset set"))
  );

  server.tool(
    "upload_image",
    "Save an image the user already has (drawn, bought or made in another tool) as a new image asset in their " +
      "Voidless library, so edit_image, rotate_sprite and animate_sprite can work on it. To clean up a messy sprite " +
      "or a video on the way in use clean_up_sprite; for a 3D model, upload_3d_model. Free, but each call saves " +
      `another copy. Pictures that are not a square of ${PIXEL_SIZE_TEXT}, 512, 768 or 1024 px are centred on the ` +
      "smallest that holds them with transparent padding (scaled down to 1024 if larger); returns the asset ID and says so.",
    {
      url: z.string().optional().describe("Public http(s) link to the image. Preferred: a long base64 string is easy to garble. Give url or image, not both"),
      image: z.string().optional().describe("Base64 image instead of url (a data: prefix is stripped automatically). Give url or image, not both"),
      type: z
        .enum(["object", "character", "character portrait", "artwork", "tileset", "ui"])
        .default("character")
        .describe("What the picture is (default 'character'), with the same meanings as generate_image's type"),
      remove_bg: z.boolean().default(false).describe("Remove the background on upload (default false). Set true for a sprite on a solid background"),
    },
    writeTool("Upload image"),
    tool(async ({ image, url, ...rest }) => {
      if (!url === !image) throw new Error(url ? "Give the image as a url or as base64 in image, not both." : "Give the image as a url or as base64 in image.");
      const body = url ? { url, ...rest } : { image: String(image).replace(/^data:[^,]*,/, ""), ...rest };
      return assetResult(await apiPost("/upload/image", body), "Upload");
    })
  );

  server.tool(
    "pixelate_image",
    "Convert an image to pixel art at a target size, with the colour count picked for that size. The PNG comes " +
      "back inline and is NOT saved to the user's library, so it has no asset ID. For a messy sprite or a video use " +
      "clean_up_sprite (saved, background removed); for a Voidless asset with its animations use resize_sprite (free). " +
      "1 credit on every call (each call bills again).",
    {
      image: z.string().describe(
        "The source image: an image key from one of your assets (as get_asset lists it), a public http(s) link " +
          "(a cdn.voidless.dev URL works), or base64 (a data: prefix is stripped automatically). Prefer a key or a link: " +
          "a long base64 string is easy to garble"
      ),
      size: sizeSchema(...PIXEL_SIZES, 512, 768, 1024).default(64)
        .describe(`Output size in px (square, default 64): ${PIXEL_SIZE_TEXT}, or 512 and 1024, drawn on a real 4x grid (128 / 256 art pixels). Smaller sizes give chunkier pixels and fewer colours`),
    },
    writeTool("Pixelate image"),
    tool(async ({ image, ...rest }) => {
      const data = await apiPost("/pixelate/image", { image: await imageBase64(image), ...rest });
      return withGallery({
        content: [
          { type: "text", text: money(data) || "Pixelated." },
          { type: "image", data: data.image, mimeType: "image/png" },
        ],
      }, data.image ? [{ kind: "image", url: `data:image/png;base64,${data.image}`, label: "Pixelated" }] : [], "Pixel art");
    })
  );

  server.tool(
    "clean_up_sprite",
    "Make a sprite or a short animation made ANYWHERE (another AI tool, an artist, a screen recording) " +
      "game-ready with Voidless's own clean-up: background removed with stray pieces checked (sparks and dust " +
      "kept, smudges removed); pixel art put on a real pixel grid with one palette and stray pixels fixed. A 1-5 s " +
      "video comes back as 16 frames: kind 'loop' cuts the cleanest loop (walk, run, idle), 'once' keeps the " +
      "whole move (attack, jump). Saved to the user's library. Give the file as a public URL (best for videos) or " +
      "base64. 1 free run a day (10 on Voidless+), then 1 credit an image, 2 a video. For a quick pixel-art " +
      "version of an already clean image, pixelate_image is enough.",
    {
      url: z.string().optional().describe("Public http(s) link to the image or video. Use this for videos"),
      file: z.string().optional().describe("Base64 file instead of url (a data: prefix is stripped automatically)"),
      kind: z.enum(["image", "video"]).optional().describe("What the file is. Inferred from the url's extension when omitted"),
      style: z.enum(["pixel", "smooth"]).default("pixel").describe("pixel = pixel art at 32-1024; smooth = clean cut-out at 512, 768 or 1024"),
      size: sizeSchema(...PIXEL_SIZES, 512, 768, 1024).optional()
        .describe(`Output size. Pixel: ${PIXEL_SIZE_TEXT}, 512 or 1024 (default 64); smooth: 512 (default), 768 or 1024`),
      motion: z.enum(["loop", "once"]).default("loop").describe("Video only: loop = find the cleanest loop; once = keep the whole clip"),
    },
    writeTool("Clean up sprite"),
    tool(async ({ url, file, kind, style, size, motion }) => {
      if (!url && !file) throw new Error("Give the file as a url or as base64 in file.");
      const pixel = style !== "smooth";
      const out = size || (pixel ? 64 : 512);
      if (!pixel && ![512, 768, 1024].includes(out)) throw new Error("Smooth art comes back at 512, 768 or 1024.");
      const guessed = /\.(mp4|webm|mov|m4v)(\?|$)/i.test(String(url || "")) ? "video"
        : /^data:video\//i.test(String(file || "")) ? "video" : "image";
      const body = { kind: kind || guessed, size: out, pixel, loop: motion };
      if (url) body.url = url;
      else body.data = String(file).replace(/^data:[^,]*,/, "");
      const data = await apiPost("/cleanup/run", body);
      const link = data.assetId ? `${APP_URL}/asset/${data.assetId}` : undefined;
      const lines = [
        `Cleaned up: ${data.kind === "video" ? `${(data.images || []).length} frames` : "1 sprite"} at ${data.size}px${data.pixel ? " pixel art" : ""}.`,
        data.assetId ? `Asset ID: ${data.assetId} · ${link}` : null,
        data.kind === "video" && Array.isArray(data.span) ? `Frames taken from ${data.span[0]}s to ${data.span[1]}s of the clip.` : null,
        data.free ? `Free run (${data.freeLeft} free left today).` : null,
        money(data),
      ].filter(Boolean);
      const content = [{ type: "text", text: lines.join("\n") }];
      if (data.kind === "video") {
        const frame = { id: 0, name: "Clean-up", type: "animation", images: data.images || [], gif: data.gif };
        content.push(...(await frameContent([frame])));
        return withGallery({ content }, frameItems(frame, data.assetId), "Clean-up");
      }
      const image = await inlineImage(data.file);
      if (image) content.push(image);
      return withGallery({ content }, [mediaItem(data.file, "Cleaned up", { link })], "Clean-up");
    })
  );

  // ---------------------------------------------------------------------------
  // Animation
  // ---------------------------------------------------------------------------

  // Room for big moves (image-api fit to room): a character that fills its frame is shrunk a little,
  // inside the same frame, so kicks and falls don't run off the edge.
  const room = z.enum(["auto", "on", "off"]).default("auto").describe(
    "Room for big moves. auto: a big move (a kick, a special, a fall, a jump) on a character that fills its " +
      "frame is drawn on a bigger canvas at the character's own size, so nothing is cut off. on: draw it a " +
      "little smaller in the same frame instead. off: neither"
  );

  server.tool(
    "animate_sprite",
    "Animate one sprite into a single 16-frame clip from a description of the motion. Only for one clip: " +
      "several facings of one character (its rotation views, one action in every direction) or several moves " +
      "go through generate_animation_set, which decides room and size once for every facing so they come out " +
      "one size; separate animate_sprite calls per facing do not match. 20 credits per clip.",
    {
      id: assetId,
      prompt: z.string().describe("The motion, e.g. 'walk cycle', 'swings sword overhead'"),
      referenceFile,
      end_frame: z.string().default("").describe(
        "Optional image for the clip to end on: an image key from any of your assets (get_asset lists them), or its " +
          "cdn.voidless.dev URL, e.g. the start image to loop, or another sprite's pose. Empty = free ending. An end " +
          "image of another size is scaled to the start image's; one of a very different shape is refused (nothing charged)"
      ),
      frameId,
      room,
    },
    writeTool("Animate sprite"),
    tool(async (args) => framesResult(await apiPost("/generate/image-animation", { ...args, mode: "f" }), args.id, "Animation"))
  );

  server.tool(
    "list_motion_presets",
    "List the 55 built-in CC0 3D skeleton motion presets (humanoid, quadruped, winged, arachnid) plus your existing animated images and characters available for animate_with_3d_motion and apply_animation_to_character. Free.",
    {},
    readTool("List 3D motion presets"),
    tool(async () => {
      const data = await apiGet("/generate/motion-sources");
      const presets = data?.presets || {};
      const lines = ["Built-in 3D motion presets (use with animate_with_3d_motion):"];
      for (const [rig, list] of Object.entries(presets)) {
        const names = (list || []).map((m) => m.id || m.name).join(", ");
        lines.push(`- ${rig} (${(list || []).length}): ${names}`);
      }
      if ((data?.imageAnims || []).length) {
        lines.push("", "Your animated images (use sourceAssetId with apply_animation_to_character):");
        for (const a of data.imageAnims.slice(0, 15)) {
          const clips = (a.clips || []).map((c) => `${c.name} (#${c.id})`).join(", ");
          lines.push(`- #${a.id} ${a.name}: ${clips}`);
        }
      }
      return text(lines.join("\n"));
    })
  );

  server.tool(
    "animate_with_3d_motion",
    "Animate a 2D character sprite into 16 transparent RGBA frames in one pass using a 3D skeleton motion. " +
      "Pass presetRig + presetMove (20 credits, call list_motion_presets for the 55 built-in moves), OR customMove for any custom 3D action like 'backflip' (20 cr to create the 3D move + 20 cr to animate = 40 credits). " +
      "Supports 8-way camera yaw (0=S, 45=SE, 90=E side, 135=NE, 180=N, 225=NW, 270=W, 315=SW) and pitch (0=Side, 30=3/4 Iso, 60=Top-Down).",
    {
      id: assetId,
      presetRig: z.enum(["humanoid", "quadruped", "winged", "arachnid"]).default("humanoid").describe("3D skeleton rig type"),
      presetMove: z.string().optional().describe("Built-in 3D preset id (e.g. 'walk', 'run', 'kick', 'attack', 'jump', 'idle', 'die', 'fly', 'gallop'). Omit if using customMove."),
      customMove: z.string().optional().describe("Custom 3D move description when no built-in preset fits (e.g. 'backflip'). Costs +20 credits."),
      yaw: z.number().default(90).describe("Camera yaw in degrees: 0=S, 45=SE, 90=E (side), 135=NE, 180=N, 225=NW, 270=W, 315=SW"),
      pitch: z.number().default(0).describe("Camera pitch in degrees: 0=Side, 30=3/4 Iso, 60=Top-Down"),
      prompt: z.string().default("").describe("Optional extra style/detail note, e.g. 'keep the glowing sword in right hand'"),
    },
    writeTool("Animate with 3D motion"),
    tool(async ({ id, presetRig, presetMove, customMove, yaw, pitch, prompt }) => {
      let customScript;
      if (customMove && customMove.trim()) {
        const cm = await apiPost("/generate/custom-motion", { rig: presetRig, prompt: customMove.trim() });
        if (!cm?.script) throw new Error(cm?.error || "Could not create custom 3D move.");
        customScript = cm.script;
      }
      if (!customScript && !(presetMove && presetMove.trim())) {
        throw new Error("Provide presetMove (from list_motion_presets) or customMove (e.g. 'backflip').");
      }
      const res = await apiPost("/generate/edit-frames", {
        id,
        mode: "transfer",
        presetRig,
        presetMove: customScript ? "" : presetMove.trim(),
        ...(customScript ? { customScript } : {}),
        yaw,
        pitch,
        clipName: customMove?.trim() || presetMove?.trim() || "3d motion",
        prompt: prompt || "",
      });
      return framesResult(res, id, "3D Motion Animation");
    })
  );

  server.tool(
    "apply_animation_to_character",
    "Copy an existing 16-frame 2D animation from one character asset onto another character asset in ONE pass (20 credits, native RGBA transparency).",
    {
      targetAssetId: assetId.describe("The target 2D character asset ID to animate"),
      sourceAssetId: assetId.describe("The source animated image asset ID to copy motion from"),
      sourceFrameId: z.number().int().optional().describe("Optional animation clip frame ID on sourceAssetId; defaults to its latest animation"),
      prompt: z.string().default("").describe("Optional style/detail note, e.g. 'keep their cloak flowing'"),
    },
    writeTool("Apply animation to character"),
    tool(async ({ targetAssetId, sourceAssetId, sourceFrameId, prompt }) => {
      const res = await apiPost("/generate/edit-frames", {
        id: targetAssetId,
        mode: "transfer",
        sourceAssetId,
        ...(sourceFrameId != null ? { sourceFrameId } : {}),
        prompt: prompt || "",
      });
      return framesResult(res, targetAssetId, "Motion Transfer");
    })
  );

  server.tool(
    "edit_animation_frames",
    "Edit or restyle all 16 frames of an existing animation clip on an image asset in one pass (20 credits, native RGBA transparency). Great for adding gear, recoloring, or restyling consistently across every frame.",
    {
      id: assetId,
      prompt: z.string().describe("What to change across all frames, e.g. 'add a purple wizard hat and golden armor'"),
      frameId: z.number().int().optional().describe("Optional animation clip frame ID; defaults to the latest animation on the asset"),
    },
    writeTool("Edit animation frames"),
    tool(async ({ id, prompt, frameId }) => {
      const asset = await apiGet(`/assets/${id}`);
      const clips = (asset?.meta_data?.frames || []).filter(
        (f) => !f.archived && Array.isArray(f.images) && f.images.length > 1 && f.name !== "rotations"
      );
      const clip = frameId != null ? clips.find((c) => Number(c.id) === Number(frameId)) : clips[clips.length - 1];
      if (!clip) throw new Error(`Asset #${id} has no animation clip to edit.`);
      const res = await apiPost("/generate/edit-frames", {
        id,
        mode: "edit",
        frames: clip.images,
        frameId: clip.id,
        prompt,
      });
      return framesResult(res, id, "Edited Animation");
    })
  );

  const pick = z.object({
    assetId: z.number().int().describe("Asset to animate"),
    frameIndex: z.number().int().nullable().optional().describe("Frame id from get_asset (e.g. an 8-way rotation frame). Omit for the asset's base image"),
    imageIndex: z.number().int().optional().describe("Which image of that frame (for a rotation frame: the facing's position in its facings list)"),
    base: z.boolean().optional().describe("true = the asset's original base image, counted as the 'down' (front) facing. Only for sprites drawn facing the camera"),
  });

  server.tool(
    "generate_animation_set",
    "Generate several animations in one job, one clip per animation, all run in parallel. For several facings " +
      "of one character (its rotation views) use this, not one animate_sprite call per facing: the set decides " +
      "room and size once for every facing, so they come out one size. Ways to use it:\n" +
      "1. A PRESET on one or more sprites: platformer-character (idle, walk, run, jump, attack-1, death, hurt) or " +
      "a top-down set (topdown-walk/run/dash/attack/idle: 8 directions; topdown-idle-4: the 4 cardinals only). Every sprite gets EVERY " +
      "action of the preset: topdown-run on one image makes all 8 runs (8 clips), not one. For one clip, pass no " +
      "preset and type the action (way 3).\n" +
      "2. A PRESET across an 8-way rotation set: one item per facing, {assetId, frameIndex:<rotation frame id>, " +
      "imageIndex:i} where i is the facing's position in the frame's facings list, and every facing gets its own " +
      "directional clip (walk-left from the left-facing image, …). If the facings list has no 'down' (the sprite " +
      "was drawn facing the camera), add {assetId, base:true} as 'down'. If it already has 'down' (a side-view " +
      "sprite), use only the rotation's own images: the base is the side view, not the front. For topdown-idle-4 " +
      "pick only the 4 cardinals (down, right, up, left). The left, up-left and down-left clips are mirrored " +
      "from their right-side twins in the same rotation set, for free; set flipFacings false to animate them too.\n" +
      "3. No preset, a typed action: one clip per image. A list of actions makes one clip per action (up to 6): " +
      "'name: description' separated by semicolons names each clip (e.g. 'attack-2: an overhead slash; block: " +
      "raise the sword to guard'); for one image a plain 'idle, run, jump' also works. Several actions on several " +
      "images: every image gets every action.\n" +
      "Cost: see get_animation_presets for the current price (20 credits per clip); " +
      "the plan below states the exact total. Mirrored clips are free and " +
      "clips that fail are refunded. Clips that come back to " +
      "their start (idle, walk, run, attack, jump, hurt, dash) end on their own first frame, so they loop; one-off " +
      "clips such as a death do not. Clips are added to their source asset as frames named after the action.\n" +
      "Price check: without expectedCost this only shows the plan (the clips it would make and the total) and charges " +
      "nothing; show it to the user, then call again with expectedCost set to that total. A plan that would charge " +
      "anything else is refused, with nothing charged.",
    {
      items: z.array(pick).min(1).max(12).describe("Images to animate, in order"),
      expectedCost: z.number().int().min(0).optional().describe("The total in credits the user confirmed from the plan. Omit to get the plan first (free)"),
      preset: z
        .enum(["platformer-character", "topdown-walk", "topdown-run", "topdown-dash", "topdown-attack", "topdown-idle", "topdown-idle-4"])
        .optional()
        .describe("Named set of actions (see get_animation_presets)"),
      prompt: z.string().default("").describe("Without a preset: the actions to make, as 'name: description' separated by semicolons. With one: optional extra direction for every clip"),
      facings: z.enum(["rotation"]).optional().describe(
        "'rotation' with ONE item and a topdown-* preset: run it on that sprite's 8-way rotation (its newest, or the " +
          "item's frameIndex), one clip per facing with the left side mirrored, as the app's Animation set does with " +
          "nothing picked. Saves listing every facing as an item (way 2). Without it a top-down preset on one image " +
          "draws every heading from that one view"
      ),
      ways: z.union([z.literal(8), z.literal(4)]).optional().describe("With facings 'rotation': 8 facings (default) or the 4 cardinals"),
      slotEnds: z
        .array(z.union([
          z.string(),
          z.null(),
          z.object({
            frameIndex: z.number().int().optional(),
            imageIndex: z.number().int().optional(),
            base: z.boolean().optional(),
          }),
        ]))
        .max(12)
        .optional()
        .describe(
          "Optional end frame per item, in items' order: an image key from any of your assets (get_asset lists " +
            "them) or its cdn.voidless.dev URL, or {frameIndex, imageIndex} / {base: true} on that item's own asset; null " +
            "= the default ending. The clip ends on that pose"
        ),
      holdFacing: z.boolean().default(false).describe("End every clip on the frame it started from, even one-off clips such as a death (by default loops end on their start and one-offs don't)"),
      flipFacings: z.boolean().default(true).describe("On an 8-way rotation set, mirror the left-side clips from the right-side ones instead of animating them (mirrored clips are free). One-sided details swap sides, as on the rotation images"),
      autoFlip: z.boolean().default(false).describe("After the run, mirror every right-side clip on the asset that has no left twin (animate only the right-facing turns, get all eight). Free"),
      room: room.describe("Room for big moves, decided once per sprite for the whole set so it is one size in every clip. " +
        "auto: if any clip is a big move (kick, special, fall, jump) and the character fills its frame, every clip of " +
        "that sprite draws it a little smaller. on: always. off: never"),
    },
    writeTool("Generate animation set"),
    tool(async (args) => {
      if (args.facings === "rotation" && (args.items.length !== 1 || !String(args.preset || "").startsWith("topdown-"))) {
        throw new Error("facings 'rotation' takes ONE item and a topdown-* preset (the sprite's rotation set is run facing by facing).");
      }
      if (args.ways && args.facings !== "rotation") throw new Error("ways goes with facings 'rotation'.");
      if (args.expectedCost === undefined || args.expectedCost === null) {
        const plan = await api("POST", "/generate/multi-animation", { ...args, planOnly: true });
        return { content: [{ type: "text", text: animationPlanText(plan) }] };
      }
      return resultsContent(await apiPost("/generate/multi-animation", args), "Animation set generated.");
    })
  );

  server.tool(
    "flip_left_side",
    "Mirror every right, up-right and down-right animation on an asset that has no left twin into one " +
      "(walk-right -> walk-left). The 8-way turns draw the left side as a mirror of the right, so animate " +
      "the right-facing turns and flip for the rest. Free (no model call). One-sided details swap sides.",
    { id: assetId },
    writeTool("Flip to left side"),
    tool(async ({ id }) => framesResult(await apiPost("/generate/flip", { id }), id, "Flip"))
  );

  server.tool(
    "reprocess_animation",
    "Free. Re-cut an asset's animations from the videos Voidless stored when it made them, with the current " +
      "pipeline: cut-out, seamless loop, 30 fps, one size across facings, steady idles. Replaces those frames in " +
      "place (same ids and names; the old images are kept and can be restored). Only for animations made in an " +
      "animation set (generate_animation_set) since Voidless started keeping their videos. frameIds: the animation " +
      "frame ids to re-cut (omit for every re-cuttable animation on the asset).",
    { id: assetId, frameIds: z.array(z.number().int()).optional().describe("Animation frame ids; omit for all") },
    writeTool("Re-cut animations"),
    tool(async ({ id, frameIds }) => framesResult(
      await apiPost("/reprocess-animation", { assetId: id, ...(frameIds && frameIds.length ? { frameIds } : {}) }), id, "Re-cut"))
  );

  server.tool(
    "resize_sprite",
    `Free. Only for images generated in Voidless (not uploads): pixel sprites of size ${PIXEL_SIZE_TEXT}, or HD ` +
      "(non-pixel, square 512/1024) images. Re-runs Voidless's pixel pass at a new size from the " +
      "art it stored, so the base image, its rotations, edits and every animation come out at the new size on one " +
      "palette and the character keeps its design (unlike generating it again smaller). On an HD image it makes a " +
      "pixel version at `size`: generate HD, then resize to 64 and to 32 for pixel versions. Makes a NEW asset; the " +
      "original is untouched.",
    {
      id: assetId,
      size: sizeSchema(...PIXEL_SIZES).optional()
        .describe(`New size in px: ${PIXEL_SIZE_TEXT}. Omit to keep the size (required for an HD image)`),
    },
    writeTool("Resize sprite"),
    tool(async ({ id, size }) => resizeResult(await apiPost("/generate/resize", { assetId: id, size }), id))
  );

  server.tool(
    "match_palette",
    `Free. Pixel images of size ${PIXEL_SIZE_TEXT}, generated in Voidless or uploaded (an HD ` +
      "image: resize_sprite it to a pixel size first). Puts 1-12 sprites on ONE shared palette so separately generated assets look like one scene. The palette is " +
      "built from all of them as colour ramps, or given as hex colours, or led by one sprite's own colours; every " +
      "frame of every sprite is remapped along the ramps so shading stays smooth. Each sprite gets a NEW asset " +
      "(originals untouched).",
    {
      ids: z.array(z.number().int()).min(1).max(12).describe("The image assets to put on one palette (1-12)"),
      colours: z.number().int().min(8).max(64).optional()
        .describe("Size of the SHARED palette all of them draw from (8-64, default 24). Each sprite keeps roughly its own colour count"),
      palette: z.array(z.string().regex(/^#?[0-9a-fA-F]{6}$/)).min(1).max(64).optional()
        .describe("Use this palette instead, as hex colours like \"#1a2b3c\""),
      lead: z.number().int().optional().describe("One of ids whose own colours are kept exactly; the others follow it"),
    },
    writeTool("Match palette"),
    tool(async ({ ids, colours, palette, lead }) =>
      matchResult(await apiPost("/generate/match-palette", { assetIds: ids, colours, palette, leadAssetId: lead })))
  );

  // ---------------------------------------------------------------------------
  // Audio
  // ---------------------------------------------------------------------------

  server.tool(
    "generate_sfx",
    "Generate one short sound effect with Voidless SFX (a coin pickup, sword hit, footstep, UI click): a 1-second MP3 saved as an " +
      "sfx asset in the user's Voidless library. For background music or a looping track use generate_music " +
      "instead. 1 credit on every call (each call makes and bills a new sound; refunded if it fails); a slow run " +
      "returns a job for check_generation. Returns the asset ID, the MP3 link and the credits left. For a free sound made " +
      "at once (114 kinds in 8-bit or high quality, up to 5 seconds, as WAV, with variations), use generate_sound.",
    {
      prompt: z
        .string()
        .trim()
        .min(1, "Describe the sound to make (prompt is empty).")
        .describe(
          "The one sound to make, with its source and character, e.g. 'retro 8-bit coin pickup, bright and short' " +
            "or 'heavy sword hitting a metal shield'. One sound per call; the clip is always 1 second long"
        ),
    },
    writeTool("Generate sound effect"),
    tool(async ({ prompt }) => assetResult(await apiPost("/generate/sfx", { prompt }), "Sound effect"))
  );

  server.tool(
    "generate_music",
    "Generate an instrumental music track with Voidless Music (no vocals) for a game: an MP3 of 30-120 seconds saved as a music " +
      "asset in the user's Voidless library. For a single short sound (a hit, a pickup, a click) use generate_sfx " +
      "instead. 2 credits on every call, whatever the length (each call makes and bills a new track; refunded if " +
      "it fails); a slow run returns a job for check_generation. Returns the asset ID, the MP3 link and the credits left. " +
      "For free game music made at once (ten styles, 8-bit or high quality, seamless loops and stingers, as WAV and MIDI), use compose_music.",
    {
      prompt: z
        .string()
        .min(10)
        .max(300)
        .describe(
          "10-300 characters naming the genre, mood, instruments and where it plays, e.g. 'upbeat chiptune with " +
            "square-wave lead for a title screen'. Leave tempo and key to bpm and keyScale, which are added to the prompt"
        ),
      duration: z.number().int().min(30).max(120).default(60).describe("Track length in seconds, 30-120 (default 60). The price does not change with length"),
      bpm: z
        .number()
        .int()
        .min(80)
        .max(200)
        .default(100)
        .describe("Tempo in beats per minute, 80-200 (default 100): about 80-100 for calm or exploration music, 120-160 for action or chases"),
      keyScale: z
        .string()
        .default("C major")
        .describe("Musical key and scale, e.g. 'A minor', 'D major' (default 'C major'). Minor keys sound darker or tenser, major keys brighter"),
    },
    writeTool("Generate music"),
    tool(async (args) => assetResult(await apiPost("/generate/music", args), "Music"))
  );

  // ---------------------------------------------------------------------------
  // Video
  // ---------------------------------------------------------------------------

  server.tool(
    "generate_video",
    "Generate a new MP4 video clip (a trailer shot, cutscene or animated background) from a prompt and 1-7 " +
      "reference images, saved as a new video asset in the user's Voidless library. To continue an existing video " +
      "use extend_video; to make a sprite move (a walk, an attack) as game frames use animate_sprite or " +
      "generate_animation_set. 15 credits per second (60 for the default 4 s), charged on every call and refunded " +
      "if it fails; a run usually takes minutes and returns a job for check_generation. Returns the asset ID, the MP4 " +
      "link and a thumbnail; pass the asset ID to extend_video to make it longer.",
    {
      prompt: z.string().describe("What happens in the clip: the action, camera movement and setting, e.g. 'slow push-in on the knight drawing his sword at dusk'"),
      images: z
        .array(z.string())
        .min(1)
        .max(7)
        .describe(
          "1-7 reference images for the characters, objects and style in the clip: image keys from get_asset, " +
            "https URLs, or data: URIs"
        ),
      duration: z.number().int().min(4).max(15).default(4).describe("Clip length in seconds, 4-15 (default 4). Cost is 15 credits per second"),
      aspect: videoAspect,
    },
    writeTool("Generate video"),
    tool(async ({ aspect, images, ...args }) => {
      // Image keys as their links (the video service downloads them); URLs and data: URIs as they are.
      const refs = images.map((r) => (/^data:/.test(r) ? r : cdnUrl(r) || r));
      return assetResult(await apiPost("/generate/video", { ...args, images: refs, ...VIDEO_SIZES[aspect] }), "Video");
    })
  );

  server.tool(
    "extend_video",
    "Make a new clip that continues an existing video asset from its last frame, added to that asset as an " +
      "extension (the original clip is kept). For a brand-new clip use generate_video. 15 credits per second " +
      "(60 for the default 4 s), charged on every call and refunded if it fails; a run usually takes minutes and " +
      "returns a job for check_generation. Returns the new clip's MP4 link; call again to keep going, since an empty " +
      "`video` continues from the latest extension.",
    {
      assetId: z.number().int().describe("The video asset to continue (from generate_video, list_assets type 'video' or get_asset)"),
      prompt: z.string().describe("What happens next, starting from the clip's last frame, e.g. 'the knight charges toward the camera'"),
      video: z
        .string()
        .default("")
        .describe(
          "Which clip to continue: a file key from get_asset's 'Video extensions' line or the asset's own file. " +
            "Empty (default) = the latest extension, or the original clip if it has none"
        ),
      duration: z.number().int().min(4).max(15).default(4).describe("Length of the new clip in seconds, 4-15 (default 4). Cost is 15 credits per second"),
      aspect: videoAspect.describe("The clip's shape, as the app's video editor offers: '16:9' (864x496, default) or '9:16' (496x864). Match the clip being continued"),
      images: z.array(z.string()).max(7).optional().describe(
        "Reference images for the characters and style (image keys from get_asset or https URLs, up to 7). Default: " +
          "the video's own references, as the app's editor sends them (its editor references, else the images it " +
          "was generated from). The clip continues from the video's last frame"
      ),
    },
    writeTool("Extend video"),
    tool(async ({ video, aspect, images, ...args }) => {
      const asset = await apiGet(`/assets/${args.assetId}`);
      const md = asset.meta_data || {};
      let source = video;
      if (!source) {
        const extensions = md.video_extensions || [];
        source = extensions.length ? extensions[extensions.length - 1].file : asset.file;
      }
      const refs = images && images.length ? images : videoReferences(md);
      // As links, as the app sends them: the video service downloads the clip's last frame and the references.
      const body = {
        ...args, video: cdnUrl(source) || source,
        images: refs.map((r) => (/^data:/.test(r) ? r : cdnUrl(r))).filter(Boolean).slice(0, 7),
        ...VIDEO_SIZES[aspect],
      };
      return extendResult(await apiPost("/generate/video-extend", body), args.assetId);
    })
  );

  // ---------------------------------------------------------------------------
  // 3D
  // ---------------------------------------------------------------------------

  server.tool(
    "generate_3d_model",
    "Generate a textured 3D model as a GLB file, from a text prompt or from one of the user's images (image_id: " +
      "the app's Convert to 3D, the image and the model linked), saved as a new model asset in the user's " +
      "Voidless library. For a model the user already has use upload_3d_model; for a 2D sprite use generate_image. " +
      "45 credits for mode 'game' (game-ready) or 5 for 'lq' (Voidless 3D), charged on every call and refunded if it fails; a slow run " +
      "returns a job for check_generation. Returns the asset ID, the GLB link, a thumbnail and the seed; a character " +
      "goes on to rig_3d_model, then animate_3d_model" + (modelSpritesOn() ? " and render_3d_sprites." : ".") +
      " For a free voxel model made at once (Voidless Monarch 3D), use generate_image with model 'free' and free.mode '3d'; " +
      "to carve a picture of four views (top, side, front, back) into a sprite stack and voxel GLB for free, make_sprite_stack.",
    {
      prompt: z.string().default("").describe(
        "The single model to make, with its shape, materials and colours, e.g. 'wooden treasure chest with iron bands'. " +
          "Required without image_id; with one it is optional (default: the image's own prompt)"
      ),
      image_id: z.number().int().optional().describe(
        "Build the model from one of your image assets instead of drawing a reference (its picture is cut out and used " +
          "as it is). The model is linked to the image, so sprites rendered from it go back onto that image"
      ),
      source_file: z.string().optional().describe(
        "With image_id: which picture of it, an image key of that asset as get_asset lists it (an edit, or one view " +
          "of a rotation set). Default: the image itself"
      ),
      type: z.enum(["object", "character"]).optional().describe(
        "'character' makes a T-posed figure ready for rigging (default 'object'; with image_id, from the image's own type)"
      ),
      style: z.string().default("low-poly").describe(
        "'low-poly' (default: faceted triangles, flat colours), 'blocky' (voxel art, built from cubes), 'claymation', 'origami', " +
          "'hand-painted' (stylized fantasy) or 'toy' (glossy vinyl figure)"
      ),
      mode: z.enum(["game", "lq", "hq"]).default("game").describe(
        "game = game-ready, a light clean mesh of about 19k triangles (45 credits); lq = Voidless 3D (5 credits). hq is an old name for game"
      ),
      bodyType: z.enum(["humanoid", "quadruped"]).optional().describe(
        "type 'character' only: the body plan (default humanoid; with image_id, the image's own). Ignored for objects"
      ),
      palette: paletteEnum().default("none")
        .describe(`Colour scheme of the model's texture, as the app's 3D generator offers (default none: the prompt's own colours). ${PALETTE_TEXT}`),
      seed: z.number().int().min(0).default(0).describe("RNG seed (0 = random, the default). The result reports the seed used"),
    },
    writeTool("Generate 3D model"),
    tool(async ({ bodyType, palette, image_id, source_file, type, ...rest }) => {
      const prompt = String(rest.prompt || "").trim();
      const fromImage = Number.isInteger(image_id);
      if (!fromImage && !prompt) throw new Error("Give a prompt, or image_id to build the model from one of your images.");
      if (source_file && !fromImage) throw new Error("source_file picks a picture of image_id's asset: give image_id too.");
      // With an image the server reads its type and body plan unless they are given (helpers in model.js).
      const kind = type || (fromImage ? undefined : "object");
      const options = {
        ...(kind === "character" ? { pose: "tpose", bodyType: bodyType || "humanoid" } : {}),
        ...(kind !== "character" && fromImage && bodyType ? { bodyType } : {}),
        ...(palette && palette !== "none" ? { palette: paletteIdOf(palette) } : {}),
      };
      const body = {
        ...rest, prompt, options,
        ...(kind ? { type: kind } : {}),
        ...(fromImage ? { image_id, ...(source_file ? { source_file } : {}) } : {}),
      };
      return assetResult(await apiPost("/generate/3d-model", body), "3D model",
        fromImage ? [`Built from image asset ${image_id}${source_file ? ` (${source_file})` : ""}, and linked to it.`] : []);
    })
  );

  server.tool(
    "upload_3d_model",
    "Add a 3D model the user already has (a GLB from Meshy, Tripo, Rodin, Blender or any other tool) to their " +
      "library as a normal 3D model, so rig_3d_model, animate_3d_model" + (modelSpritesOn() ? " and render_3d_sprites" : "") + " work on it like on " +
      "one made with generate_3d_model. A binary glTF 2.0 (.glb) up to 40 MB with everything embedded; Draco- or " +
      "meshopt-compressed files are refused (export without mesh compression). The thumbnail is drawn from the " +
      "front. Give it as a public URL (best: a long base64 string is easy to garble) or as base64. Free.",
    {
      url: z.string().optional().describe("Public http(s) link to the .glb. Use this when the file is online"),
      glb: z.string().optional().describe("Base64 .glb instead of url (a data: prefix is stripped automatically)"),
      name: z.string().max(120).optional().describe("What the model is, e.g. 'knight' (default: the file's name)"),
    },
    writeTool("Upload 3D model"),
    tool(async ({ url, glb, name }) => {
      if (!url === !glb) throw new Error(url ? "Give the model as a url or as base64 in glb, not both." : "Give the model as a url or as base64 in glb.");
      const body = { ...(url ? { url } : { glb: String(glb).replace(/^data:[^,]*,/, "") }), ...(name ? { name } : {}) };
      const data = await apiPost("/upload/model", body);
      return assetResult(data, "3D model upload", [
        `Next: rig_3d_model with id ${data.assetId} (adds a skeleton), then animate_3d_model for its moves` +
          (modelSpritesOn() ? ", and render_3d_sprites to turn a move into 2D sprites." : "."),
      ]);
    })
  );

  server.tool(
    "rig_3d_model",
    "Add a skeleton to a 3D model so it can be animated: a humanoid, a four-legged animal, a winged creature or " +
      "an arachnid; a rigid prop (a chest, a door, a cart) gets one body bone and moves as one piece. Run before " +
      "animate_3d_model. 30 credits.",
    {
      id: z.number().int().describe("3D model asset ID"),
    },
    writeTool("Rig 3D model"),
    tool(async (args) => rigResult(await apiPost("/generate/model-rig", args), args.id))
  );

  server.tool(
    "animate_3d_model",
    "Animate a rigged 3D model. Either a ready-made move (free; characters: idle, walk, run, jump, attack, " +
      "punch, kick, wave, hurt, death, cast, dance; four-legged animals: idle, walk, run, jump, attack, sit, hurt, " +
      "death), a move copied from another of the user's rigged models (free: from_id + from_animation), or a " +
      "description of any motion ('wag its tail', 'open the lid', 20 credits). Returns the clip, a GLB of the " +
      "skeleton's motion that plays on the rigged model, and its animation id (" + (modelSpritesOn() ? "render_3d_sprites' animation, " : "") +
      "from_animation when copying it); get_asset on the model lists every animation's id.",
    {
      id: z.number().int().describe("Rigged 3D model asset ID"),
      preset: z.string().optional().describe("Ready-made move id, e.g. 'walk' (free)"),
      from_id: z.number().int().optional().describe("Copy a move from this other rigged model (free)"),
      from_animation: z.number().int().optional().describe("The animation id on from_id to copy"),
      prompt: z.string().optional().describe("Or describe the motion, e.g. 'a spinning kick' (20 credits)"),
      duration: z.number().int().min(1).max(10).optional().describe("Whole seconds (1-10), for a described motion (default: its natural length)"),
    },
    writeTool("Animate 3D model"),
    tool(async (args) => modelAnimationResult(await apiPost("/generate/model-animation", args), args.id, args.prompt))
  );

  if (modelSpritesOn()) server.tool(
    "render_3d_sprites",
    "Render a 3D model as 2D game sprites: one of its moves (from animate_3d_model) or the model standing, " +
      "seen from 8 directions, 4, the two sides of a platformer, 4 isometric diagonals, or the front. 16 frames " +
      "by default, at 32-512 px (pixel art up to 128, from the same pass as generated sprites, each clip steadied as " +
      "they are; smooth above). Saved as an animated sprite asset linked to the model, one animation per direction, " +
      "ready to export as a sheet or edit. Every render of the same model goes onto that one asset, and rendering " +
      "a move again replaces its earlier render (same frame ids) instead of adding a second copy. Free.",
    {
      id: z.number().int().describe("3D model asset ID"),
      animation: z
        .string()
        .optional()
        .describe("The move to render: its name ('walk'), preset or animation id. Empty = the model standing"),
      directions: z
        .enum(["eight", "four", "platformer", "isometric", "front"])
        .default("eight")
        .describe("Which views: 8 around, 4 (down/right/up/left), platformer (right, left, side-on), isometric diagonals, or the front"),
      size: sizeSchema(32, 48, 64, 96, 128, 256, 512)
        .default(128)
        .describe("Sprite size in pixels: 32, 48, 64, 96 and 128 come out as pixel art, 256 and 512 as smooth renders"),
      frames: z.number().int().min(2).max(32).default(16).describe("Frames per direction (default 16)"),
      angle: z.union([z.literal(30), z.literal(0)]).optional()
        .describe("Camera angle above the ground: 30 (a game's 3/4 view) or 0 (side-on). Default: 0 for platformer, 30 otherwise"),
    },
    writeTool("Render 3D sprites"),
    tool(async (args) => spritesResult(await apiPost("/generate/model-sprites", args), args.id))
  );

  // The inline gallery, and the tools whose results it shows.
  server.registerResource(
    "gallery",
    GALLERY_URI,
    { title: "Voidless results", description: "Shows the images, animations, video and audio a tool made.", mimeType: GALLERY_MIME },
    async () => ({
      contents: [{
        uri: GALLERY_URI,
        mimeType: GALLERY_MIME,
        text: GALLERY_HTML,
        _meta: {
          ui: { csp: { resourceDomains: [CDN_URL] }, prefersBorder: false },
          "openai/widgetCSP": { resource_domains: [CDN_URL], connect_domains: [] },
          "openai/widgetDescription": "The images and animations Voidless just made.",
        },
      }],
    })
  );
  const galleryMeta = { ui: { resourceUri: GALLERY_URI }, "ui/resourceUri": GALLERY_URI, "openai/outputTemplate": GALLERY_URI };
  for (const name of GALLERY_TOOLS) {
    const t = server._registeredTools?.[name];
    if (t) t.update({ _meta: { ...(t._meta || {}), ...galleryMeta } });
  }

  return server;
}
