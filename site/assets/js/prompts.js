// Pure builders for the Codex prompts, exactly as templated in SPEC.md
// ("Game page behaviour"). No DOM access: pass absolute URLs in.

/**
 * @param {object} game  normalised game from catalog.js
 * @param {{romUrl: string, pageUrl: string}} urls  absolute URLs
 */
export function installPrompt(game, { romUrl, pageUrl }) {
  let provenance = 'This is an original homebrew Game Boy Color game shared by its creator on Chromatic Hub';
  if (game.license) provenance += `, released under the ${game.license} license`;
  if (game.sourceUrl) provenance += `; source: ${game.sourceUrl}`;
  provenance += '. It is not a commercial game.';

  return [
    'Use @ModRetro Chromatic Plugin to install a homebrew game on my connected Chromatic cartridge.',
    '',
    `Game: ${game.title} by ${game.creator.name}`,
    `Download the ROM from: ${romUrl}`,
    `Expected SHA-256: ${game.rom.sha256}`,
    `Size: ${game.rom.sizeBytes ?? "unknown"} bytes`,
    `Game page: ${pageUrl}`,
    '',
    provenance,
    '',
    'Download the file, check that its SHA-256 matches, inspect it, then flash it to my cartridge. I understand this erases the game and may erase the saves currently on that cartridge.',
  ].join('\n');
}

export function tryOnDevicePrompt(game, { romUrl, pageUrl }) {
  return [
    'Use @ModRetro Chromatic Plugin to stream a live demo of a homebrew game to my connected Chromatic without writing to the cartridge.',
    '',
    `Game: ${game.title} by ${game.creator.name}`,
    `Download the ROM from: ${romUrl}`,
    `Expected SHA-256: ${game.rom.sha256}`,
    `Game page: ${pageUrl}`,
    '',
    'Download the file, check that its SHA-256 matches, then stream a two-minute live demo so I can try its controls, video and audio.',
  ].join('\n');
}

export function remixPrompt(game) {
  const lines = [
    `Use @ModRetro Chromatic Plugin to create a new GB Studio project for an original Game Boy Color game inspired by "${game.title}" by ${game.creator.name}.`,
    '',
    `Concept: ${game.concept || game.description}`,
  ];
  if (game.sourceUrl) lines.push(`Reference source: ${game.sourceUrl}`);
  lines.push('', 'Make it my own game rather than a copy: propose three twists on the concept, then build the one I pick.');
  return lines.join('\n');
}

function escapeAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The embed snippet from SPEC.md ("Player contract"). */
export function embedSnippet(game, playerUrl) {
  return `<iframe src="${escapeAttr(playerUrl)}" width="480" height="432" style="border:0" allow="fullscreen; gamepad; autoplay" title="${escapeAttr(game.title)} on Chromatic Hub"></iframe>`;
}
