/** The largest limits that could be signed until 24 December 2026. Sites hold
 * grants with them for ten years, so these numbers never change. */
export const OLD_LARGEST_LIMITS = {
  songs: 100_000,
  pinAdds: 1_000_000,
  pinBytes: "109951162777600",
  recognitionRequests: 1_000_000,
  postFeeWei: "10000000000000000000",
};
