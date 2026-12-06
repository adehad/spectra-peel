import { ByteVector, File, Picture, PictureType, TagTypes, XiphComment } from "node-taglib-sharp";

export function writeTags(
  path: string,
  tags: readonly (readonly [string, string])[],
  cover?: Uint8Array,
): void {
  const file = File.createFromPath(path);
  try {
    const xiph = file.getTag(TagTypes.Xiph, true);
    if (!(xiph instanceof XiphComment)) throw new Error(`No Xiph comment block in ${path}`);
    for (const [key, value] of tags) xiph.setFieldAsStrings(key, value);
    if (cover !== undefined) {
      const picture = Picture.fromData(ByteVector.fromByteArray(cover));
      picture.type = PictureType.FrontCover;
      picture.description = "";
      picture.filename = "";
      file.tag.pictures = [picture];
    }
    file.save();
  } finally {
    file.dispose();
  }
}
