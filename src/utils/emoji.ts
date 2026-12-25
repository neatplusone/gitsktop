/// Render `:shortcode:` emoji in commit messages, the way GitHub and gitmoji
/// commits use them (`:sparkles: add feature`, `:bug: fix crash`). A curated
/// map of the common gitmoji set plus the emoji that actually show up in
/// commit history — not the full ~1800-entry catalog, which would bloat the
/// bundle for tokens no one writes in commits. Unknown codes are left as-is,
/// so `:not_a_real_code:` renders verbatim rather than disappearing.

const EMOJI: Record<string, string> = {
  // gitmoji — https://gitmoji.dev (the ones people actually type)
  art: "🎨",
  zap: "⚡️",
  fire: "🔥",
  bug: "🐛",
  ambulance: "🚑️",
  sparkles: "✨",
  memo: "📝",
  rocket: "🚀",
  lipstick: "💄",
  tada: "🎉",
  white_check_mark: "✅",
  lock: "🔒️",
  closed_lock_with_key: "🔐",
  bookmark: "🔖",
  rotating_light: "🚨",
  construction: "🚧",
  green_heart: "💚",
  arrow_down: "⬇️",
  arrow_up: "⬆️",
  pushpin: "📌",
  construction_worker: "👷",
  chart_with_upwards_trend: "📈",
  recycle: "♻️",
  heavy_plus_sign: "➕",
  heavy_minus_sign: "➖",
  wrench: "🔧",
  hammer: "🔨",
  globe_with_meridians: "🌐",
  pencil2: "✏️",
  poop: "💩",
  rewind: "⏪️",
  twisted_rightwards_arrows: "🔀",
  package: "📦️",
  alien: "👽️",
  truck: "🚚",
  page_facing_up: "📄",
  boom: "💥",
  bento: "🍱",
  wheelchair: "♿️",
  bulb: "💡",
  beers: "🍻",
  speech_balloon: "💬",
  card_file_box: "🗃️",
  loud_sound: "🔊",
  mute: "🔇",
  busts_in_silhouette: "👥",
  children_crossing: "🚸",
  building_construction: "🏗️",
  iphone: "📱",
  clown_face: "🤡",
  egg: "🥚",
  see_no_evil: "🙈",
  camera_flash: "📸",
  alembic: "⚗️",
  mag: "🔍️",
  label: "🏷️",
  seedling: "🌱",
  triangular_flag_on_post: "🚩",
  goal_net: "🥅",
  dizzy: "💫",
  wastebasket: "🗑️",
  passport_control: "🛂",
  adhesive_bandage: "🩹",
  monocle_face: "🧐",
  coffin: "⚰️",
  test_tube: "🧪",
  necktie: "👔",
  stethoscope: "🩺",
  bricks: "🧱",
  technologist: "🧑‍💻",
  money_with_wings: "💸",
  thread: "🧵",
  safety_vest: "🦺",

  // Common general GitHub shortcodes seen in commits / PRs
  warning: "⚠️",
  x: "❌",
  heavy_check_mark: "✔️",
  question: "❓",
  exclamation: "❗",
  100: "💯",
  eyes: "👀",
  "+1": "👍",
  thumbsup: "👍",
  "-1": "👎",
  thumbsdown: "👎",
  heart: "❤️",
  star: "⭐",
  star2: "🌟",
  sos: "🆘",
  new: "🆕",
  ok: "🆗",
  up: "🆙",
  wave: "👋",
  raised_hands: "🙌",
  pray: "🙏",
  muscle: "💪",
  clap: "👏",
  point_right: "👉",
  checkered_flag: "🏁",
  snowflake: "❄️",
  sunny: "☀️",
  cloud: "☁️",
  computer: "💻",
  gear: "⚙️",
  key: "🔑",
  link: "🔗",
  books: "📚",
  clipboard: "📋",
  calendar: "📅",
  hourglass: "⌛",
  gem: "💎",
  crown: "👑",
  robot: "🤖",
  ghost: "👻",
  skull: "💀",
  smile: "😄",
  smiley: "😃",
  grin: "😁",
  joy: "😂",
  sweat_smile: "😅",
  thinking: "🤔",
  tada2: "🎊",
  fireworks: "🎆",
  gift: "🎁",
  trophy: "🏆",
  medal: "🏅",
  dart: "🎯",
  hammer_and_wrench: "🛠️",
  toolbox: "🧰",
  magnet: "🧲",
  broom: "🧹",
  soap: "🧼",
  shield: "🛡️",
  hourglass_flowing_sand: "⏳",
  zzz: "💤",
};

// Matches `:code:` where code is the shortcode chars. Kept narrow so ordinary
// text with a stray colon (`see foo: bar`) never triggers a lookup.
const SHORTCODE_RE = /:([a-z0-9_+-]+):/gi;

/**
 * Replace known `:shortcode:` tokens in `text` with their emoji. Unknown
 * codes pass through unchanged. Case-insensitive on the code.
 */
export function renderEmojiShortcodes(text: string): string {
  if (!text || !text.includes(":")) return text;
  return text.replace(SHORTCODE_RE, (whole, code: string) => {
    const emoji = EMOJI[code.toLowerCase()];
    return emoji ?? whole;
  });
}

export interface EmojiQuery {
  /** Index of the opening colon. */
  start: number;
  query: string;
}

/** The shortcode being typed at the caret, if any. Needs a colon at the start of a
 * word and a character after it, so `12:30`, `foo:bar` and `feat: x` stay quiet. */
export function emojiQueryAt(text: string, caret: number): EmojiQuery | null {
  const m = /(^|[\s(\[{])(:)([a-z0-9_+-]{1,40})$/i.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: m.index + m[1].length, query: m[3].toLowerCase() };
}

/** Prefix matches first, then matches anywhere in the name. */
export function searchEmoji(query: string, limit = 8): { code: string; emoji: string }[] {
  const q = query.toLowerCase();
  const prefix: string[] = [];
  const inside: string[] = [];
  for (const code of Object.keys(EMOJI)) {
    if (code.startsWith(q)) prefix.push(code);
    else if (code.includes(q)) inside.push(code);
  }
  return [...prefix.sort(), ...inside.sort()]
    .slice(0, limit)
    .map((code) => ({ code, emoji: EMOJI[code] }));
}

/** Replace the query with the finished shortcode. Writes the code rather than the
 * glyph, because that's what the history renders and what gitmoji tooling reads. */
export function applyEmoji(
  text: string,
  caret: number,
  query: EmojiQuery,
  code: string
): { text: string; caret: number } {
  const inserted = `:${code}: `;
  const after = text.slice(caret).replace(/^ /, "");
  return {
    text: text.slice(0, query.start) + inserted + after,
    caret: query.start + inserted.length,
  };
}
