-- Shared fixture for the Python <-> Worker parity tests
-- (tests/test_worker_parity.py and worker/queries.pg.test.ts).
-- Both run the same queries over these rows and must produce
-- tests/fixtures/worker_parity/expected.json exactly.
-- Covers: hidden photos, undated photos, ties on taken_at, an album whose
-- photos are all hidden, an empty album, Google-made and "people" albums,
-- Hebrew titles, more than COVER_COUNT photos, people counts and ordering.

INSERT INTO people (id, name) VALUES
  ('noa', 'Noa Shapira'),
  ('avi', 'Avi Shapira'),
  ('eti', 'Eti Shapira');

INSERT INTO photos (id, storage_path, original_filename, taken_at, location_name,
                    caption, tags, activities, content_type, subject_type,
                    primary_focus, indoor_outdoor, setting_type, sharpness,
                    face_clarity_score, description, hidden_at, hidden_by) VALUES
  ('a000000000000001', 'photos/a1.jpg', 'a1.jpg', '2019-07-01T10:00:00', 'Reykjavik',
   'Family at a waterfall', '["waterfall","family"]', '["hiking"]', 'photo', 'people',
   'people', 'outdoor', 'nature', 'sharp', 4, 'Iceland day 1', NULL, NULL),
  ('a000000000000002', 'photos/a2.jpg', 'a2.jpg', '2019-07-01T10:00:00', NULL,
   'Same minute as a1', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('a000000000000003', 'photos/a3.jpg', 'a3.jpg', '2019-07-02T08:30:00', 'Vik',
   'Black sand beach', '["beach"]', '[]', 'photo', 'landscape', 'scenery', 'outdoor',
   'beach', 'soft', NULL, NULL, NULL, NULL),
  ('a000000000000004', 'photos/a4.jpg', 'a4.jpg', '2019-07-03T09:00:00', NULL,
   'Hidden one', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL,
   '2026-12-01T00:00:00+00:00', 'admin@example.com'),
  ('a000000000000005', 'photos/a5.jpg', 'a5.jpg', NULL, NULL,
   'Undated scan', NULL, NULL, 'document', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('a000000000000006', 'photos/a6.jpg', 'a6.jpg', '2019-07-03T18:00:00', NULL,
   'Sunset', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('b000000000000001', 'photos/b1.jpg', 'b1.jpg', '1998-05-05T12:00:00', NULL,
   'Grandma young', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('b000000000000002', 'photos/b2.jpg', 'b2.jpg', '2024-01-01T12:00:00', NULL,
   'Grandma later', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('c000000000000001', 'photos/c1.jpg', 'c1.jpg', '2021-03-03T12:00:00', NULL,
   'Only hidden', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL,
   '2026-12-02T00:00:00+00:00', 'admin@example.com'),
  ('d000000000000001', 'photos/d1.jpg', 'd1.jpg', '2022-09-09T12:00:00', NULL,
   'Trip photo', NULL, NULL, 'photo', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);

INSERT INTO photo_people (photo_id, person_id) VALUES
  ('a000000000000001', 'noa'),
  ('a000000000000001', 'avi'),
  ('a000000000000002', 'noa'),
  ('a000000000000003', 'eti'),
  ('a000000000000004', 'noa'),
  ('a000000000000004', 'eti'),
  ('b000000000000001', 'eti'),
  ('b000000000000002', 'eti');

INSERT INTO albums (id, folder_name, title, album_date, access, source) VALUES
  ('alb_iceland', 'Iceland 2019', 'Iceland 2019', '2019-07-01', 'private', 'takeout'),
  ('alb_grandma', 'אתי', 'אתי', NULL, 'shared', 'takeout'),
  ('alb_hidden', 'Hidden only', 'Hidden only', NULL, NULL, 'takeout'),
  ('alb_empty', 'Empty', 'Empty', NULL, NULL, 'takeout'),
  ('alb_trip', 'Trip to Vietnam', 'Trip to Vietnam', NULL, NULL, 'takeout'),
  ('alb_pair', 'Noa & Avi', 'Noa & Avi', NULL, NULL, 'takeout');

INSERT INTO photo_albums (photo_id, album_id) VALUES
  ('a000000000000001', 'alb_iceland'),
  ('a000000000000002', 'alb_iceland'),
  ('a000000000000003', 'alb_iceland'),
  ('a000000000000004', 'alb_iceland'),
  ('a000000000000005', 'alb_iceland'),
  ('a000000000000006', 'alb_iceland'),
  ('b000000000000001', 'alb_grandma'),
  ('b000000000000002', 'alb_grandma'),
  ('a000000000000003', 'alb_grandma'),
  ('c000000000000001', 'alb_hidden'),
  ('d000000000000001', 'alb_trip'),
  ('d000000000000001', 'alb_pair'),
  ('a000000000000004', 'alb_hidden');

-- Embeddings for the /search cases. Each photo points mostly along one or
-- two of the first few axes; the tests' fake embedder turns a query like
-- "v:1=1,2=0.5" into the vector with those weights (0 elsewhere), so the
-- ranking is fixed and has no ties. year mirrors taken_at (NULL if undated).
INSERT INTO embeddings (photo_id, embedding, embed_model, year)
SELECT e.photo_id,
       (SELECT array_agg(CASE g WHEN 1 THEN e.w1 WHEN 2 THEN e.w2 WHEN 3 THEN e.w3
                                WHEN 4 THEN e.w4 ELSE 0 END ORDER BY g)
        FROM generate_series(1, 1536) g)::real[]::vector,
       'fake', e.year
FROM (VALUES
  ('a000000000000001', 1.0, 0.2, 0.0, 0.0, 2019),
  ('a000000000000002', 0.8, 0.0, 0.6, 0.0, 2019),
  ('a000000000000003', 0.3, 1.0, 0.0, 0.0, 2019),
  ('a000000000000004', 1.0, 0.1, 0.0, 0.0, 2019),
  ('a000000000000005', 0.7, 0.0, 0.0, 0.7, NULL),
  ('a000000000000006', 0.4, 0.0, 1.0, 0.0, 2019),
  ('b000000000000001', 0.5, 0.5, 0.0, 0.1, 1998),
  ('b000000000000002', 0.2, 0.0, 0.0, 1.0, 2024),
  ('c000000000000001', 0.9, 0.0, 0.0, 0.4, 2021),
  ('d000000000000001', 0.0, 0.6, 0.8, 0.0, 2022)
) AS e(photo_id, w1, w2, w3, w4, year);
