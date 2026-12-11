-- Existing case-colliding accounts are preserved for manual resolution. Do not
-- allow new collisions, even when two requests race through application checks.
CREATE TRIGGER users_email_casefold_insert
BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM users WHERE lower(trim(email)) = lower(trim(NEW.email)))
BEGIN
  SELECT RAISE(ABORT, 'email_identity_conflict');
END;
--> statement-breakpoint
CREATE TRIGGER users_email_casefold_update
BEFORE UPDATE OF email ON users
WHEN NEW.email != OLD.email AND EXISTS (
  SELECT 1 FROM users WHERE id != OLD.id AND lower(trim(email)) = lower(trim(NEW.email))
)
BEGIN
  SELECT RAISE(ABORT, 'email_identity_conflict');
END;
