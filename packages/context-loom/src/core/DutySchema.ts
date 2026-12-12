// No link to the tracked-matter table. A duty can be ready before an output,
// before a committed judgment view and without any longitudinal matter.
// Bodies live only in the reviewed head and its existing human-edit history.
export const dutySchema = `
CREATE TABLE IF NOT EXISTS duties (
  id TEXT PRIMARY KEY, context TEXT NOT NULL, basis TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('staged','current')), data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE INDEX IF NOT EXISTS duties_by_context ON duties(context);
CREATE TABLE IF NOT EXISTS duty_outputs (
  id TEXT PRIMARY KEY, duty TEXT NOT NULL REFERENCES duties(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version>0), proof TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE INDEX IF NOT EXISTS outputs_by_duty ON duty_outputs(duty);
CREATE TABLE IF NOT EXISTS duty_queue (
  context TEXT PRIMARY KEY, basis TEXT NOT NULL, scope INTEGER NOT NULL,
  generation INTEGER NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
`;
