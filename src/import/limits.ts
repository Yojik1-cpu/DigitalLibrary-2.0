export type UploadLimits = {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxXmlBytes: number;
  maxCompressionRatio: number;
  ratioMinBytes: number;
};

export const uploadLimits: UploadLimits = {
  maxCompressedBytes: 32 * 1024 * 1024,
  maxUncompressedBytes: 128 * 1024 * 1024,
  maxEntries: 4000,
  maxXmlBytes: 2 * 1024 * 1024,
  maxCompressionRatio: 100,
  ratioMinBytes: 1024 * 1024,
};
