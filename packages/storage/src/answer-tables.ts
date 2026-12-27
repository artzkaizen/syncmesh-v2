/** The tables a device keeps the key holder's answers in, and the writes it refused as they were signed. */
export const answerTables = (
  answers: string,
  refused: string,
  postgres: boolean,
): readonly string[] => {
  const [int, blob] = postgres ? ["BIGINT", "BYTEA"] : ["INTEGER", "BLOB"];
  return [
    `CREATE TABLE IF NOT EXISTS ${answers} (
      peer TEXT NOT NULL,
      seq ${int} NOT NULL,
      through ${int} NOT NULL,
      signer TEXT NOT NULL,
      verdict TEXT NOT NULL,
      tag TEXT,
      issued_ms ${int} NOT NULL,
      PRIMARY KEY (peer, seq, through)
    )`,
    `CREATE TABLE IF NOT EXISTS ${refused} (
      peer TEXT NOT NULL,
      seq ${int} NOT NULL,
      core ${blob} NOT NULL,
      PRIMARY KEY (peer, seq)
    )`,
  ];
};
