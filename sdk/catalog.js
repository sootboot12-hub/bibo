// Zero-dependency Bibo Arcade catalog validator (shared by SDK, CI & creator tooling).

export function validateArcadeCatalog(entries) {
  const errors = [];
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, errors: ['Catalog must be a non-empty JSON array.'] };
  }
  const seenUrls = new Set();
  const seenTitles = new Set();
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    const tag = `Entry #${i + 1}`;
    if (!item || typeof item !== 'object') {
      errors.push(`${tag}: must be an object.`);
      continue;
    }
    for (const field of ['title', 'creator', 'description', 'url']) {
      if (typeof item[field] !== 'string' || !item[field].trim()) {
        errors.push(`${tag}: missing non-empty "${field}".`);
      }
    }
    if (typeof item.title === 'string') {
      const key = item.title.trim().toLowerCase();
      if (seenTitles.has(key)) errors.push(`${tag}: duplicate title "${item.title}".`);
      seenTitles.add(key);
    }
    if (typeof item.url === 'string') {
      try {
        const parsed = new URL(item.url);
        if (parsed.protocol !== 'https:') {
          errors.push(`${tag}: url must use https:// (${item.url}).`);
        }
        if (
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname.endsWith('.local')
        ) {
          errors.push(`${tag}: url cannot point to a local host (${item.url}).`);
        }
        if (seenUrls.has(parsed.href)) {
          errors.push(`${tag}: duplicate url (${item.url}).`);
        }
        seenUrls.add(parsed.href);
      } catch {
        errors.push(`${tag}: invalid url (${item.url}).`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
