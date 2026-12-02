// Both catalogues serve artwork at arbitrary sizes through the URL; ask for what is shown.
export function artworkAt(url, size) {
  if (!url) return '';
  if (!Number.isFinite(size) || size <= 0) return url;
  const px = Math.round(size);
  if (/mzstatic\.com/.test(url)) return url.replace(/\/\d+x\d+bb\./, `/${px}x${px}bb.`);
  if (/dzcdn\.net\/images\/(?:cover|artist|playlist)\//.test(url)) {
    const side = Math.min(1000, px);
    return url.replace(/\/\d+x\d+-/, `/${side}x${side}-`);
  }
  return url;
}

export function artworkSrcSet(url) {
  if (!url || !(/mzstatic\.com/.test(url) || /dzcdn\.net\/images\/(?:cover|artist|playlist)\//.test(url))) return undefined;
  return [160, 320, 600, 1000].map(size => `${artworkAt(url, size)} ${size}w`).join(', ');
}
