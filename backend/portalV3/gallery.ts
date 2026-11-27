export type GalleryItem = {
  assetId: string;
  revision: number;
  alt?: Record<string, string>;
  caption?: Record<string, string>;
  cover?: boolean;
};

const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCALE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const ITEM_FIELDS = new Set(['assetId', 'revision', 'alt', 'caption', 'cover']);

export class GalleryValidationError extends Error {
  readonly status = 400;
  readonly code = 'WP24_INVALID_GALLERY';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateText(value: unknown, position: number, label: string): Record<string, string> {
  if (!isRecord(value)) throw new GalleryValidationError(`${label} của ảnh ${position} phải là nội dung theo ngôn ngữ.`);
  const entries: [string, string][] = [];
  for (const [locale, text] of Object.entries(value)) {
    if (!LOCALE.test(locale) || typeof text !== 'string' || text.length>1000 || entries.length>=25) {
      throw new GalleryValidationError(`${label} của ảnh ${position} có ngôn ngữ hoặc nội dung không hợp lệ.`);
    }
    entries.push([locale, text]);
  }
  return Object.fromEntries(entries);
}

export function validateGallery(input: unknown): GalleryItem[] {
  if (!Array.isArray(input) || input.length > 20) {
    throw new GalleryValidationError('Bộ ảnh phải là danh sách có tối đa 20 ảnh.');
  }
  const keys=new Set<string>();
  let hasCover=false;
  return Array.from(input, (item: unknown, index) => {
    const position = index + 1;
    if (!isRecord(item) || Object.keys(item).some(key => !ITEM_FIELDS.has(key))) {
      throw new GalleryValidationError(`Thông tin của ảnh ${position} không hợp lệ.`);
    }
    const { assetId, revision, cover } = item;
    if (typeof assetId !== 'string' || !ASSET_ID.test(assetId) || typeof revision !== 'number' ||
        !Number.isInteger(revision) || revision < 1 || revision > 2147483647) {
      throw new GalleryValidationError(`Cần định danh và phiên bản tài nguyên hợp lệ cho ảnh ${position}.`);
    }
    const key=`${assetId.toLowerCase()}:${revision}`;
    if(keys.has(key)) throw new GalleryValidationError('Một phiên bản ảnh chỉ xuất hiện một lần trong bộ ảnh.');
    keys.add(key);
    const result: GalleryItem = { assetId:assetId.toLowerCase(), revision };
    if (Object.prototype.hasOwnProperty.call(item, 'alt')) result.alt = validateText(item.alt, position, 'Mô tả');
    if (Object.prototype.hasOwnProperty.call(item, 'caption')) result.caption = validateText(item.caption, position, 'Chú thích');
    if (Object.prototype.hasOwnProperty.call(item, 'cover')) {
      if (typeof cover !== 'boolean') throw new GalleryValidationError(`Giá trị ảnh bìa của ảnh ${position} không hợp lệ.`);
      if(cover&&hasCover) throw new GalleryValidationError('Bộ ảnh chỉ được có một ảnh đại diện.');
      if(cover) hasCover=true;
      result.cover = cover;
    }
    return result;
  });
}
