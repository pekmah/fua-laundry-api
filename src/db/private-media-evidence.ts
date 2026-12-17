import { createHash } from 'node:crypto';

/** Reader must bound allocation while streaming. Results are point-in-time and never authorize mapping. */
export type PrivateImageRow = {
  imageId: number; orderId: number | null; ownerId: number | null; branchId: number | null;
  url: string; publicId: string; mediaId: string | null; objectKey: string | null;
  size: number | null; sha256: string | null; contentType: string | null;
};
export async function verifyPrivateImages(rows: PrivateImageRow[], read: (key: string, size: number) => Promise<Uint8Array>) {
  const images = new Set<number>(), media = new Set<string>();
  for (const r of rows) {
    if (!Number.isSafeInteger(r.imageId) || r.imageId < 1 || images.has(r.imageId) || !Number.isSafeInteger(r.orderId) || !r.orderId || r.orderId < 1 || (r.ownerId === null && r.branchId === null) || (r.ownerId !== null && (!Number.isSafeInteger(r.ownerId) || r.ownerId < 1)) || (r.branchId !== null && (!Number.isSafeInteger(r.branchId) || r.branchId < 1)) ||
        !r.mediaId || !/^[a-f0-9]{32}$(?![\s\S])/.test(r.mediaId) || media.has(r.mediaId) || r.url !== `/private-media/${r.mediaId}` || r.publicId !== `private:${r.mediaId}` ||
        !r.objectKey || !/^(?:migration-staging|private-uploads)\/[a-f0-9]{32}\/[a-f0-9]{64}$(?![\s\S])/.test(r.objectKey) ||
        !Number.isSafeInteger(r.size) || !r.size || r.size < 1 || r.size > 20 * 1024 * 1024 || !r.sha256 || !/^[a-f0-9]{64}$(?![\s\S])/.test(r.sha256) ||
        !r.contentType || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(r.contentType)) throw new Error('Private image registry invalid');
    images.add(r.imageId); media.add(r.mediaId);
    const bytes = await read(r.objectKey, r.size);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== r.size || createHash('sha256').update(bytes).digest('hex') !== r.sha256) throw new Error('Private object unavailable or changed');
  }
  return { imagesVerified: rows.length, productionAuthorized: false as const };
}
