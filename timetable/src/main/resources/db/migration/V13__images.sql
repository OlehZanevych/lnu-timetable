-- Uploaded images: a faculty's emblem, and a photo for a lecturer, a student and a user account.
--
-- Three tables, because three different things are true here. A *file* exists once however many
-- times it is uploaded; an *image* is one person's upload of it, which they own; a *link* says that
-- some entity shows that image. Moodle separates contents from file records in the same way, and
-- Rails' Active Storage separates blobs from attachments, for the same reasons: it is what lets
-- identical files be stored once without making two people share ownership, and what makes «unused»
-- a question with an exact answer.
--
-- The bytes are not in the database. They live under `app.media.storage-path`, and a backup of one
-- without the other is half a backup.
--
-- Nothing existing changes: no column is added to faculties, lecturers, students or users. They do
-- each gain an AFTER DELETE trigger, which is what removes a deleted row's links.

-- ---------------------------------------------------------------- what an image can be attached to

-- The entity types an image may be linked to. Values are the same UPPER_SNAKE_CASE names
-- `permissions.resource_type` uses, so `FACULTY` means one thing in both tables. Adding a type is
-- three lines: a value here, a branch in check_image_link_entity(), and a trigger on its table.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'image_entity_type') THEN
        CREATE TYPE image_entity_type AS ENUM ('FACULTY', 'LECTURER', 'STUDENT', 'USER');
    END IF;
END
$$;

-- What the image is to that entity. PROFILE is *the* picture — a faculty's emblem, a person's
-- photo — and there is at most one (image_links_one_profile below). GALLERY is any number of
-- others, in `position` order; nothing in the client writes it yet.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'image_role') THEN
        CREATE TYPE image_role AS ENUM ('PROFILE', 'GALLERY');
    END IF;
END
$$;

-- ---------------------------------------------------------------- the file on disk

-- One row per distinct stored file. `sha256` is the hash of the bytes *as stored*, after
-- optimisation, and is both the key that makes a second identical upload reuse this file and the
-- name of its directory under app.media.storage-path. Nothing here says who uploaded it: that is a
-- fact about an upload, and several uploads may share a file.
CREATE TABLE IF NOT EXISTS media_files
(
    id            BIGSERIAL PRIMARY KEY,
    sha256        CHAR(64)     NOT NULL UNIQUE,
    -- The hash of the file as it arrived. Lets the same original, uploaded again, be recognised
    -- before it is decoded rather than after. Not unique and not authoritative: two different
    -- originals may optimise to one file, and then only the first one's hash is kept.
    source_sha256 CHAR(64)     NOT NULL,
    content_type  VARCHAR(100) NOT NULL,
    size_bytes    BIGINT       NOT NULL CHECK (size_bytes > 0),
    -- Nullable because a file need not be a picture; required for the ones that are.
    width         INTEGER CHECK (width > 0),
    height        INTEGER CHECK (height > 0),
    created_at    TIMESTAMP    NOT NULL DEFAULT now(),
    CONSTRAINT media_files_image_size_check CHECK (
        content_type NOT LIKE 'image/%' OR (width IS NOT NULL AND height IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS media_files_source_idx ON media_files (source_sha256);

-- ---------------------------------------------------------------- the uploaded image

-- One row per upload, and the thing that is owned, delegated, linked and deleted. Two people who
-- upload the same picture get a row each over one file, so either may delete theirs without
-- touching the other's.
--
-- `owner_id` holds MANAGE over the row by being named here, with no row in `permissions`
-- (@PermissionOwner on the Image entity); what is delegated to others is an ordinary grant on
-- resource_type 'IMAGE'. Deleting the account leaves the image to the administrators.
CREATE TABLE IF NOT EXISTS images
(
    id            BIGSERIAL PRIMARY KEY,
    file_id       BIGINT    NOT NULL REFERENCES media_files (id) ON DELETE RESTRICT,
    owner_id      BIGINT REFERENCES users (id) ON DELETE SET NULL,
    -- As the uploader's computer called it. For display only; no path is ever built from it.
    original_name VARCHAR(255),
    created_at    TIMESTAMP NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS images_file_idx ON images (file_id);
CREATE INDEX IF NOT EXISTS images_owner_idx ON images (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS images_created_idx ON images (created_at);

-- ---------------------------------------------------------------- which entity shows it

-- `entity_id` has no foreign key because its table depends on `entity_type`. The two triggers
-- below are that foreign key: one refuses a link to a row that does not exist, the other removes
-- the links of a row that is deleted — including by a cascade, which fires row triggers too.
--
-- ON DELETE RESTRICT on image_id is what «unused» rests on: an image that is linked cannot be
-- deleted by anything, so a clean-up racing with a new link fails rather than taking the picture
-- off somebody's page.
CREATE TABLE IF NOT EXISTS image_links
(
    id          BIGSERIAL PRIMARY KEY,
    image_id    BIGINT            NOT NULL REFERENCES images (id) ON DELETE RESTRICT,
    entity_type image_entity_type NOT NULL,
    entity_id   BIGINT            NOT NULL,
    role        image_role        NOT NULL DEFAULT 'PROFILE',
    position    INTEGER           NOT NULL DEFAULT 0,
    created_by  BIGINT REFERENCES users (id) ON DELETE SET NULL,
    created_at  TIMESTAMP         NOT NULL DEFAULT now(),
    CONSTRAINT image_links_unique UNIQUE (entity_type, entity_id, role, image_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS image_links_one_profile
    ON image_links (entity_type, entity_id) WHERE role = 'PROFILE';
CREATE INDEX IF NOT EXISTS image_links_image_idx ON image_links (image_id);

-- FOR KEY SHARE is the lock a real foreign key takes: the entity cannot be deleted between this
-- check and the commit that makes the link visible to the delete trigger.
CREATE OR REPLACE FUNCTION check_image_link_entity() RETURNS trigger LANGUAGE plpgsql AS
$$
DECLARE
    found_id BIGINT;
BEGIN
    CASE NEW.entity_type
        WHEN 'FACULTY'  THEN SELECT id INTO found_id FROM faculties WHERE id = NEW.entity_id FOR KEY SHARE;
        WHEN 'LECTURER' THEN SELECT id INTO found_id FROM lecturers WHERE id = NEW.entity_id FOR KEY SHARE;
        WHEN 'STUDENT'  THEN SELECT id INTO found_id FROM students  WHERE id = NEW.entity_id FOR KEY SHARE;
        WHEN 'USER'     THEN SELECT id INTO found_id FROM users     WHERE id = NEW.entity_id FOR KEY SHARE;
    END CASE;
    IF found_id IS NULL THEN
        RAISE EXCEPTION 'image_links: no % with id %', NEW.entity_type, NEW.entity_id
            USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER image_links_check_entity
    BEFORE INSERT OR UPDATE OF entity_type, entity_id ON image_links
    FOR EACH ROW EXECUTE FUNCTION check_image_link_entity();

CREATE OR REPLACE FUNCTION delete_image_links_of_entity() RETURNS trigger LANGUAGE plpgsql AS
$$
BEGIN
    DELETE FROM image_links WHERE entity_type = TG_ARGV[0]::image_entity_type AND entity_id = OLD.id;
    RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER faculties_delete_image_links AFTER DELETE ON faculties
    FOR EACH ROW EXECUTE FUNCTION delete_image_links_of_entity('FACULTY');
CREATE OR REPLACE TRIGGER lecturers_delete_image_links AFTER DELETE ON lecturers
    FOR EACH ROW EXECUTE FUNCTION delete_image_links_of_entity('LECTURER');
CREATE OR REPLACE TRIGGER students_delete_image_links AFTER DELETE ON students
    FOR EACH ROW EXECUTE FUNCTION delete_image_links_of_entity('STUDENT');
CREATE OR REPLACE TRIGGER users_delete_image_links AFTER DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION delete_image_links_of_entity('USER');

-- Grants on an image go with it. Images are deleted by the thousand in a clean-up, and a grant on
-- an id that names nothing is a row nobody will ever find again.
CREATE OR REPLACE FUNCTION delete_grants_of_image() RETURNS trigger LANGUAGE plpgsql AS
$$
BEGIN
    DELETE FROM permissions WHERE resource_type = 'IMAGE' AND resource_id = OLD.id;
    RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER images_delete_grants AFTER DELETE ON images
    FOR EACH ROW EXECUTE FUNCTION delete_grants_of_image();
