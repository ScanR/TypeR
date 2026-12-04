const getImageBaseName = (image) => {
  if (image?.baseName) return String(image.baseName);
  const source = String(image?.name || image?.path || "");
  const fileName = source.split(/[\\/]/).pop() || "";
  return fileName.replace(/\.[^.]+$/, "");
};

export const getImagePageNumber = (image) => {
  const matches = getImageBaseName(image).match(/[0-9]+/g);
  if (!matches?.length) return null;

  const pageNumber = Number(matches[matches.length - 1]);
  return Number.isSafeInteger(pageNumber) && pageNumber > 0 ? pageNumber : null;
};

// A spread is named after its pages ("02-03", "ch4_02-ch4_03"): the pages
// before its last one, when their numbers follow one another.
export const getImageSpreadPages = (image) => {
  const parts = getImageBaseName(image).split("-");
  if (parts.length < 2) return [];
  const numbers = parts.map((part) => {
    const match = part.match(/([0-9]+)\s*$/);
    return match ? Number(match[1]) : NaN;
  });
  for (let i = 0; i < numbers.length; i++) {
    if (!Number.isSafeInteger(numbers[i]) || numbers[i] <= 0) return [];
    if (i > 0 && numbers[i] !== numbers[i - 1] + 1) return [];
  }
  return numbers.slice(0, -1);
};

export const createPageImageLookup = (images = []) => {
  const candidates = new Map();

  images.forEach((image) => {
    const pageNumber = getImagePageNumber(image);
    if (pageNumber === null) return;

    if (!candidates.has(pageNumber)) {
      candidates.set(pageNumber, image);
      return;
    }

    // A duplicate number is ambiguous, so keep the legacy positional fallback.
    candidates.set(pageNumber, null);
  });

  // A spread is also the page of its first pages, where no image is that page
  // by its own number. Two spreads for one page are ambiguous too.
  const spreads = new Map();
  images.forEach((image) => {
    getImageSpreadPages(image).forEach((pageNumber) => {
      if (candidates.has(pageNumber)) return;
      spreads.set(pageNumber, spreads.has(pageNumber) ? null : image);
    });
  });
  spreads.forEach((image, pageNumber) => {
    if (image) candidates.set(pageNumber, image);
  });

  return candidates;
};

export const getImageForPage = (images, pageNumber, lookup = null) => {
  const normalizedPageNumber = Number(pageNumber);
  if (!Number.isSafeInteger(normalizedPageNumber) || normalizedPageNumber <= 0) return null;

  const pageImages = Array.isArray(images) ? images : [];
  const pageLookup = lookup || createPageImageLookup(pageImages);
  return pageLookup.get(normalizedPageNumber) || pageImages[normalizedPageNumber - 1] || null;
};
