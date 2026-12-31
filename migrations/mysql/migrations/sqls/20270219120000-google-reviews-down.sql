-- Drops the reply log too: export google_review_reply first if it is needed.
DROP TABLE IF EXISTS google_review_reply;
DROP TABLE IF EXISTS google_review;
DROP TABLE IF EXISTS google_review_location;
DROP TABLE IF EXISTS google_review_connection;

DELETE FROM `permissions` WHERE `permission_key` IN ('view_google_reviews', 'reply_google_reviews', 'manage_google_reviews');
DELETE FROM `all_permissions` WHERE `permission_key` IN ('view_google_reviews', 'reply_google_reviews', 'manage_google_reviews');
