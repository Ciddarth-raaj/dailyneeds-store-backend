/**
 * Model that reads expiry photos and matches them to the item master. Kept in
 * ONE place so an accuracy shift after a version change is traceable - the
 * scan response reports which model produced it.
 */
const EXPIRY_SCAN_MODEL = "claude-opus-5-5";

/** At most this many photos per scan (front of pack + date panel). */
const EXPIRY_SCAN_MAX_PHOTOS = 2;

/** Item-master candidates offered to the matcher (and to staff) per item. */
const EXPIRY_SCAN_CANDIDATES = 12;

/** Below this, the matcher's pick is shown but not pre-selected. */
const EXPIRY_SCAN_MATCH_THRESHOLD = 0.6;

module.exports = {
  EXPIRY_SCAN_MODEL,
  EXPIRY_SCAN_MAX_PHOTOS,
  EXPIRY_SCAN_CANDIDATES,
  EXPIRY_SCAN_MATCH_THRESHOLD,
};
