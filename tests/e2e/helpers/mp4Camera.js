// Both images come from public UI surfaces. The reference is a screenshot of
// the editor itself, before the export dialog opens.
export async function compareCameraPixels({ screenshot, frame, decoded }) {
  const reference = new Image();
  reference.src = screenshot;
  await reference.decode();

  let exported;
  if (decoded) {
    exported = document.createElement('video');
    exported.preload = 'auto';
    await new Promise((resolve, reject) => {
      exported.onloadeddata = resolve;
      exported.onerror = () => reject(new Error(exported.error.message));
      exported.src = frame;
    });
  } else {
    exported = new Image();
    exported.src = frame;
    await exported.decode();
  }

  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const scale = Math.min(1280 / reference.width, 720 / reference.height);
  const width = reference.width * scale;
  const height = reference.height * scale;
  const left = (1280 - width) / 2;
  const top = (720 - height) / 2;
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 1280, 720);
  ctx.drawImage(reference, left, top, width, height);
  const expected = ctx.getImageData(0, 0, 1280, 720).data;
  ctx.drawImage(exported, 0, 0);
  const actual = ctx.getImageData(0, 0, 1280, 720).data;

  // Compare filled regions, tolerating antialiasing and AVC chroma subsampling.
  // Keeping the caption separate prevents the larger nodes hiding a lost overlay.
  const classify = (pixels, index, y) => {
    const r = pixels[index],
      g = pixels[index + 1],
      b = pixels[index + 2];
    if (b > r + 65 && b > g + 55) return 'blue';
    if (g > r + 55 && g > b + 35) return 'green';
    if (r > g + 80 && b > g + 35) return 'magenta';
    if (y > top + height * 0.7 && Math.max(r, g, b) < 110) return 'caption';
    return null;
  };
  const counts = Object.fromEntries(
    ['blue', 'green', 'caption'].map(key => [
      key,
      { expected: 0, actual: 0, overlap: 0 },
    ])
  );
  let offscreenColor = 0;
  let inkInPadding = 0;
  for (let y = 0; y < 720; y += 2) {
    for (let x = 0; x < 1280; x += 2) {
      const i = 4 * (y * 1280 + x);
      const a = classify(expected, i, y);
      const b = classify(actual, i, y);
      if (counts[a]) counts[a].expected++;
      if (counts[b]) counts[b].actual++;
      if (a === b && counts[a]) counts[a].overlap++;
      if (b === 'magenta') offscreenColor++;
      if (
        (x < left - 3 || x > left + width + 3) &&
        Math.min(actual[i], actual[i + 1], actual[i + 2]) < 210
      ) {
        inkInPadding++;
      }
    }
  }
  return {
    size: [
      exported.videoWidth ?? exported.width,
      exported.videoHeight ?? exported.height,
    ],
    counts,
    offscreenColor,
    inkInPadding,
  };
}
