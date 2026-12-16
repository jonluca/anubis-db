import type { DomainResult } from "../types";

interface SubdomainRecord {
  subdomain: string;
}

interface DomainSubdomainsRecord {
  subdomains_json: string | null;
}

const MAX_SUBDOMAINS = 10_000;
const MAX_SUBDOMAINS_JSON_BYTES = 2_000_000;
const SMALL_ARRAY_BYTES = 4_096;
const COUNT_LIMIT_MESSAGE =
  "Subdomain limit exceeded: domains support at most 10,000 unique subdomains";
const BYTE_LIMIT_MESSAGE =
  "Subdomains JSON is too large for D1: limit is 2,000,000 bytes";

interface MergeState {
  created: number;
  valid: number;
  inserted_count: number;
  exceeds_count_limit: number;
}

// IN builds an indexed input set once, avoiding a stored-array scan per input.
// Leave additions lazy so disjoint inputs can use the original JSON directly.
const MERGE_INPUTS_SQL = `
  WITH existing AS MATERIALIZED (
    SELECT id, subdomains_json,
      CASE WHEN json_valid(subdomains_json) AND instr(subdomains_json, char(0)) = 0
        THEN json_type(subdomains_json) = 'array' ELSE 0 END AS is_array
    FROM domains WHERE domain = ?1
  ), stored_entries AS NOT MATERIALIZED (
    SELECT value, type, CAST(key AS INTEGER) AS position
    FROM json_each(COALESCE(
      (SELECT CASE WHEN is_array THEN subdomains_json ELSE '[]' END FROM existing),
      '[]'
    ))
  ), incoming AS NOT MATERIALIZED (
    SELECT value, CAST(key AS INTEGER) AS position FROM json_each(?2)
  ), stored_summary AS MATERIALIZED (
    SELECT COUNT(*) AS stored_count,
      COALESCE(MIN(type = 'text'), 1) AS valid,
      json_group_array(DISTINCT value) FILTER (
        WHERE type = 'text' AND value IN (SELECT value FROM incoming)
      ) AS matches_json
    FROM stored_entries
  ), additions AS NOT MATERIALIZED (
    SELECT value, position FROM incoming WHERE value NOT IN (
      SELECT value FROM json_each((SELECT matches_json FROM stored_summary))
    )
  ), merge_counts AS (
    SELECT stored_count, valid,
      json_array_length(?2) - json_array_length(matches_json) AS inserted_count
    FROM stored_summary
  ), merge_state AS MATERIALIZED (
    SELECT
      NOT EXISTS (SELECT 1 FROM existing) AS created,
      NOT EXISTS (SELECT 1 FROM existing WHERE NOT is_array)
        AND valid AS valid,
      inserted_count,
      CASE WHEN inserted_count = 0 OR stored_count + inserted_count <= ?3 THEN 0
      ELSE (SELECT COUNT(DISTINCT value) FROM stored_entries)
        + inserted_count > ?3 END AS exceeds_count_limit
    FROM merge_counts
  )
`;

const MERGE_SUBDOMAINS_SQL = `${MERGE_INPUTS_SQL}, candidate AS MATERIALIZED (
  SELECT CASE WHEN (SELECT stored_count FROM stored_summary) > 0 THEN
    substr(
      rtrim((SELECT subdomains_json FROM existing), char(9) || char(10) || char(13) || ' '),
      1,
      length(rtrim((SELECT subdomains_json FROM existing), char(9) || char(10) || char(13) || ' ')) - 1
    ) || ',' || substr(
      -- The bound array is already unique and ordered. Rebuild only for overlaps.
      CASE WHEN inserted_count = json_array_length(?2) THEN ?2 ELSE (
        SELECT json_group_array(value) FROM (SELECT value FROM additions ORDER BY position)
      ) END, 2)
  ELSE ?2 END AS subdomains_json
  FROM merge_state
  WHERE valid AND inserted_count > 0 AND NOT exceeds_count_limit
), merged AS MATERIALIZED (
  SELECT CASE WHEN length(CAST(subdomains_json AS BLOB)) <= ?4 THEN subdomains_json
  ELSE (
    -- Compact only when preserved whitespace/escapes could put the row over the limit.
    SELECT json_group_array(value) FROM (
      SELECT value FROM (
        SELECT value, position, 0 AS source FROM stored_entries
        UNION ALL
        SELECT value, position, 1 AS source FROM additions
      ) ORDER BY source, position
    )
  ) END AS subdomains_json FROM candidate
)
INSERT INTO domains (id, domain, subdomains_json)
SELECT (SELECT id FROM existing), ?1, subdomains_json FROM merged
WHERE length(CAST(subdomains_json AS BLOB)) <= ?4
ON CONFLICT(domain) DO UPDATE SET
  subdomains_json = excluded.subdomains_json,
  updated_at = CURRENT_TIMESTAMP
`;

export class SubdomainLimitError extends Error {
  name = "SubdomainLimitError";
}

class DomainsModel {
  /**
   * Get all subdomains for a domain
   */
  async getSubdomains(db: D1Database, domain: string): Promise<string[]> {
    try {
      const record = await db
        .prepare("SELECT subdomains_json FROM domains WHERE domain = ?")
        .bind(domain)
        .first<DomainSubdomainsRecord>();

      if (!record) {
        return [];
      }

      const subdomains = parseSubdomainsJson(record.subdomains_json);
      if (subdomains) {
        return subdomains;
      }

      throw new Error(`Invalid subdomains JSON for domain: ${domain}`);
    } catch (error) {
      if (!isMissingSubdomainsJsonColumnError(error)) {
        throw error;
      }
    }

    return this.getSubdomainsFromRows(db, domain);
  }

  private async getSubdomainsFromRows(
    db: D1Database,
    domain: string,
  ): Promise<string[]> {
    const query = `
      SELECT s.subdomain
      FROM subdomains s
      JOIN domains d ON s.domain_id = d.id
      WHERE d.domain = ?
    `;

    const result = await db.prepare(query).bind(domain).all<SubdomainRecord>();
    return (result.results || []).map((row) => row.subdomain);
  }

  /**
   * Add subdomains to a domain (creates domain if doesn't exist)
   */
  async addSubdomainsToDomain(
    db: D1Database,
    domain: string,
    subdomains: string[],
  ): Promise<DomainResult> {
    const result = (
      insertedSubdomainCount: number,
      created = false,
    ): DomainResult => ({
      domain,
      acceptedSubdomainCount: subdomains.length,
      insertedSubdomainCount,
      created,
    });
    if (subdomains.length === 0) {
      return result(0);
    }

    const uniqueSubdomains = [...new Set(subdomains)];
    const incomingJson = JSON.stringify(uniqueSubdomains);
    const encoder = new TextEncoder();
    const incomingBytes = encoder.encode(incomingJson).length;
    if (incomingBytes > MAX_SUBDOMAINS_JSON_BYTES) {
      throw new SubdomainLimitError(BYTE_LIMIT_MESSAGE);
    }

    // Return the array for full domains, small rows, or submissions at least as
    // large as the stored data. A NULL column leaves a large partial array in D1.
    const existing = await db
      .prepare(
        `SELECT CASE
           WHEN length(CAST(subdomains_json AS BLOB)) <= ?2 THEN subdomains_json
           WHEN json_valid(subdomains_json) THEN
             CASE WHEN json_array_length(subdomains_json) >= ?3 THEN subdomains_json END
         END AS subdomains_json FROM domains WHERE domain = ?1`,
      )
      .bind(domain, Math.max(SMALL_ARRAY_BYTES, incomingBytes), MAX_SUBDOMAINS)
      .first<DomainSubdomainsRecord>();

    if (!existing) {
      if (uniqueSubdomains.length > MAX_SUBDOMAINS) {
        throw new SubdomainLimitError(COUNT_LIMIT_MESSAGE);
      }
      const created = await db
        .prepare(
          `INSERT INTO domains (domain, subdomains_json)
           SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM domains WHERE domain = ?1)
           RETURNING id`,
        )
        .bind(domain, incomingJson)
        .first();
      if (created) {
        return result(uniqueSubdomains.length, true);
      }
    } else if (existing.subdomains_json !== null) {
      const original = parseSubdomainsJson(existing.subdomains_json);
      if (!original) {
        throw new Error(`Invalid subdomains JSON for domain: ${domain}`);
      }
      const stored = new Set(original);
      const additions = uniqueSubdomains.filter((value) => !stored.has(value));
      if (!additions.length) {
        return result(0);
      }
      if (stored.size + additions.length > MAX_SUBDOMAINS) {
        throw new SubdomainLimitError(COUNT_LIMIT_MESSAGE);
      }

      // Preserve legacy duplicates and order. Only replace the exact snapshot
      // we validated, even if a concurrent write has the same timestamp.
      const merged = JSON.stringify([...original, ...additions]);
      if (encoder.encode(merged).length > MAX_SUBDOMAINS_JSON_BYTES) {
        throw new SubdomainLimitError(BYTE_LIMIT_MESSAGE);
      }
      const updated = await db
        .prepare(
          `UPDATE domains SET subdomains_json = ?, updated_at = CURRENT_TIMESTAMP
           WHERE domain = ? AND subdomains_json = ? RETURNING id`,
        )
        .bind(merged, domain, existing.subdomains_json)
        .first();
      if (updated) {
        return result(additions.length);
      }
    }

    // Large partial rows and lost insert/update races use the atomic merge.
    // The batch sees one snapshot and counts only this request's additions.
    const [preflight, write] = await db.batch<MergeState>([
      db
        .prepare(`${MERGE_INPUTS_SQL} SELECT * FROM merge_state`)
        .bind(domain, incomingJson, MAX_SUBDOMAINS),
      db
        .prepare(MERGE_SUBDOMAINS_SQL)
        .bind(domain, incomingJson, MAX_SUBDOMAINS, MAX_SUBDOMAINS_JSON_BYTES),
    ]);
    const state = preflight.results[0];

    if (!state?.valid) {
      throw new Error(`Invalid subdomains JSON for domain: ${domain}`);
    }

    if (state.inserted_count > 0 && write.meta.changes === 0) {
      throw new SubdomainLimitError(
        state.exceeds_count_limit ? COUNT_LIMIT_MESSAGE : BYTE_LIMIT_MESSAGE,
      );
    }

    return result(state.inserted_count, Boolean(state.created));
  }
}

const parseSubdomainsJson = (value: string | null): string[] | null => {
  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.every((subdomain) => typeof subdomain === "string")
    ) {
      return parsed;
    }
  } catch {
    return null;
  }

  return null;
};

const isMissingSubdomainsJsonColumnError = (error: unknown) =>
  String(error).includes("no such column: subdomains_json");

// Export singleton instance
const Domains = new DomainsModel();
export default Domains;
