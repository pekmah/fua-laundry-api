import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { verifyPrivateImages, type PrivateImageRow } from './private-media-evidence';

it('verifies exact private image identity, bounded size and bytes without authorizing cutover', async () => {
  const bytes=Buffer.from('synthetic'), id='a'.repeat(32);
  const row:PrivateImageRow={imageId:1,orderId:1,ownerId:1,branchId:null,url:`/private-media/${id}`,publicId:`private:${id}`,mediaId:id,objectKey:`private-uploads/${'b'.repeat(32)}/${'c'.repeat(64)}`,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),contentType:'image/png'};
  expect(await verifyPrivateImages([row],async()=>bytes)).toEqual({imagesVerified:1,productionAuthorized:false});
  await expect(verifyPrivateImages([row],async()=>Buffer.from('corrupt'))).rejects.toThrow('changed');
  await expect(verifyPrivateImages([{...row,objectKey:row.objectKey+'\n'}],async()=>bytes)).rejects.toThrow('registry');
  await expect(verifyPrivateImages([row,row],async()=>bytes)).rejects.toThrow('registry');
  await expect(verifyPrivateImages([{...row,branchId:null,ownerId:null}],async()=>bytes)).rejects.toThrow('registry');
  for (const patch of [{orderId:-1},{orderId:0},{orderId:Number.MAX_SAFE_INTEGER+1},{ownerId:-1},{branchId:-1},{ownerId:0},{branchId:Number.MAX_SAFE_INTEGER+1}]) await expect(verifyPrivateImages([{...row,...patch}],async()=>bytes)).rejects.toThrow('registry');
});
