import { seeksOperationalRecords } from "./search-quality";

const businessIntent = /\b(agency|business|company|clients?|customers?|services?|team|founder|operates?|operations?|operational|org chart|decid\w*|decisions?|meetings?|transcripts?|proposals?|contracts?|pricing|retainers?|stakeholders?|deliverables?|action items?|next steps?)\b/i;
const facets = /^(company|business|agency|overview|profile|services?|offer(?:s|ed|ings?)?|provide[sd]?|team|members?|founder|founded|structure|operational|operations?|operates?|including|its|clients?|customers?|meetings?|transcripts?|decisions?|decide[ds]?|agreed?|discuss(?:ed)?|recent|latest|last|key|website|information|details|documentation|notes)$/i;

export function recallTopic(query: string) {
	const topic = query.match(/\b(?:know about|summary of|information about|tell me about)\s+([^?!;\n]+?)(?:[.?!;](?:\s|$)|$)/i)?.[1];
	return (topic || query)
		.replace(/^(?:please\s+)?(?:search|check|look up|find|recall)(?:\s+(?:in|your|the|connected|memory|manas|for|about))*(?=\s)/i, "")
		.replace(/(?:[.,;?!]\s*|\s+)(?:please\s+)?(?:cite|include|list|provide|with)\s+(?:(?:your|the|supporting)\s+)?(?:sources?|citations?|references?)\b.*$/i, "")
		.replace(/['’]s\b/gi, "")
		.replace(/\b(what|who|when|where|how|why|did|do|does|our|we|is|are|was|were|the|a|an|about|for|of|to|in|on|and|please|remember|my|can|you|tell|me|summarize|know|connected|memory|use|your|summary|give)\b/gi, " ")
		.replace(/\s+/g, " ").trim() || query;
}

export function businessTopic(query: string) {
	if (seeksOperationalRecords(query) || /\b(archive[sd]?|chat history|approval logs?|environment.context)\b/i.test(query)) return;
	const topic = recallTopic(query);
	const terms = topic.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	const explicit = businessIntent.test(query);
	// Short names can be client lookups. Confirm against business records before
	// changing ranking, so ordinary keyword searches retain their usual semantics.
	if (!terms.length || (!explicit && terms.length > 4)) return;
	const anchors = terms.filter(word => explicit ? !facets.test(word) : word !== "website");
	return { explicit, topic, anchor: (anchors.length ? anchors : terms).join(" "), decision: /\b(decid\w*|decisions?|agreed?|next steps?)\b/i.test(query) };
}

type Store = { query<T extends Record<string, unknown>>(sql: string, params: (string | number | null)[]): Promise<T[]> };
type Topic = NonNullable<ReturnType<typeof businessTopic>>;

// Select one substantive passage per document *before* applying the limit.
// The main FTS list can consist entirely of chunks from one long agent log.
// Client labels can identify a meeting whose takeaways omit the client's name.
// A company label alone is too broad for that substitution.
export async function businessPassages(store: Store, plan: Topic, limit: number, tenant: string, brain?: string, labels?: string[]) {
	return store.query<{id: string; family: string; targeted: boolean}>(`
		WITH docs AS MATERIALIZED (
			SELECT d.id, d.path, d.source_updated_at,
				CASE WHEN d.path ~* '(^|/)(decisions?/|decisions?[.-])' OR d.source_type = 'decision' THEN 'decision'
					WHEN d.source_type LIKE 'fathom%' OR d.path LIKE 'meetings/%' OR d.source_type = 'meeting' THEN 'meeting'
					WHEN d.path ~* '^(organizations|companies|business|clients|contexts|people)/' OR d.source_type IN ('client','business','organization') THEN 'document'
					WHEN d.path ~* '^profile/(work|projects|expertise)[.-]' THEN 'profile'
					WHEN $7::int = 1 AND (d.source_type IS NULL OR d.source_type IN ('manual','filesystem','manas-memory')) THEN 'note'
				END AS family,
				d.source_metadata->>'businessLabels' AS labels
			FROM brain_documents d
			WHERE d.tenant_id=$1 AND ($2::text IS NULL OR d.brain_id=$2)
				AND d.deleted_at IS NULL AND NOT d.stale
				AND ($3::jsonb IS NULL OR d.access_labels <@ $3::jsonb)
				AND d.path !~* '(^|/)index[.]md$'
				AND (d.source_type IS DISTINCT FROM 'legacy-archive' OR
					d.path ~* '^(organizations|companies|business|clients|contexts|people|profile|meetings|decisions)/')
		), sources AS MATERIALIZED (
			SELECT *, family='meeting' AND position($6 in coalesce(labels,'')) > 0 AS client,
				family='document' AND to_tsvector('simple',regexp_replace(path,'[^[:alnum:]]',' ','g'))
					@@ plainto_tsquery('simple',$4) AS named
			FROM docs WHERE family IS NOT NULL
		), best AS (
			SELECT c.*, d.family, d.path, d.source_updated_at,
				(d.named OR d.client OR (d.family='document' AND c.exact AND c.summary)) AS targeted
			FROM sources d CROSS JOIN LATERAL (
				SELECT id, search_vector @@ plainto_tsquery('simple',$5) AS exact,
					text ~* '^#+ (key takeaways|decisions?|next steps|action items|project overview|overview)' AS summary,
					ts_rank_cd(search_vector, plainto_tsquery('simple',$4)) AS relevance
				FROM brain_chunks WHERE document_id=d.id AND text NOT LIKE '---%'
					AND (search_vector @@ plainto_tsquery('simple',$4)
						OR (d.named AND text ~* '^#+ (project )?overview')
						OR (d.client AND text ~* '^#+ (key takeaways|decisions?|next steps|action items)'))
				ORDER BY summary DESC, exact DESC, ts_rank_cd(search_vector, plainto_tsquery('simple',$5)) DESC,
					(text LIKE '# %') DESC, relevance DESC, ordinal LIMIT 1
			) c
			WHERE $7::int = 1 OR EXISTS (SELECT 1 FROM sources WHERE named OR client)
				OR ($9::int > 1 AND (d.family='meeting' OR (d.family='document' AND c.exact AND c.summary)))
		)
		SELECT id, family, targeted FROM best
		ORDER BY row_number() OVER (PARTITION BY family ORDER BY targeted DESC, exact DESC, summary DESC,
			relevance DESC, source_updated_at DESC NULLS LAST, path),
			($10::int=1 AND family='decision') DESC, targeted DESC, exact DESC, summary DESC, relevance DESC, path, id LIMIT $8`,
		[tenant, brain ?? null, labels === undefined ? null : JSON.stringify(labels), plan.anchor, plan.topic,
			'"client/' + plan.anchor.replaceAll(" ", "-") + '"', plan.explicit ? 1 : 0, limit, plan.anchor.split(" ").length, plan.decision ? 1 : 0]);
}

export function machineRecord(path: string) {
	return /(^|\/)(index\.md$|the following is the codex agent history|a previous agent produced the plan|<?(?:environment_context|recommended_plugins|external_codex_apps_open_page))/i.test(path.replace(/-/g, " "));
}
