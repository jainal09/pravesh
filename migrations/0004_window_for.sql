-- Who a window lets in, when it is not the people registered for the window's own event.
-- For example: meals on the quiz day are for quiz participants only, so the quiz-day lunch window
-- has for_kind = 'quiz'. NULL means the window's own kind. everyone_eligible still wins over both.
ALTER TABLE checkpoints ADD COLUMN for_kind TEXT
  CHECK (for_kind IS NULL OR for_kind IN ('quiz', 'conference', 'breakfast', 'lunch', 'high_tea'));
