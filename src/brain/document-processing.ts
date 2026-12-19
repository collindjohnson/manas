import type { BrainStore } from "./store";

export type DocumentProcessingKind = "embedding" | "labeling";
export type DocumentProcessingStatus = "pending" | "processing" | "complete" | "failed";

/** Keep the per-document projection aligned with the durable job that owns it. */
export async function syncDocumentProcessingWithJob(
	store: BrainStore,
	input: {
		tenantId: string;
		brainId: string;
		documentId: string;
		contentHash: string;
		modelIdentity: string;
		kind: DocumentProcessingKind;
		jobId: string;
	},
): Promise<void> {
	const rows = await store.query<{ status: string; last_error: string | null }>(
		"SELECT status,last_error FROM brain_jobs WHERE tenant_id=$1 AND id=$2",
		[input.tenantId, input.jobId],
	);
	const job = rows[0];
	const status: DocumentProcessingStatus =
		job?.status === "running" ? "processing" :
		job?.status === "complete" ? "complete" :
		job?.status === "failed" || job?.status === "cancelled" ? "failed" : "pending";
	await store.query(
		"INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status,started_at,completed_at,last_error) VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7='processing' THEN now() ELSE NULL END,CASE WHEN $7='complete' THEN now() ELSE NULL END,CASE WHEN $7='failed' THEN $8 ELSE NULL END) ON CONFLICT (tenant_id,brain_id,document_id,content_hash,model_identity,kind) DO UPDATE SET status=EXCLUDED.status,started_at=CASE WHEN EXCLUDED.status='processing' THEN COALESCE(brain_document_processing.started_at,now()) ELSE NULL END,completed_at=CASE WHEN EXCLUDED.status='complete' THEN COALESCE(brain_document_processing.completed_at,now()) ELSE NULL END,last_error=EXCLUDED.last_error,updated_at=now()",
		[input.tenantId, input.brainId, input.documentId, input.contentHash, input.modelIdentity, input.kind, status, job?.last_error ?? null],
	);
}

export async function setDocumentProcessingStatus(
	store: BrainStore,
	input: {
		tenantId: string;
		brainId: string;
		documentId: string;
		contentHash: string;
		modelIdentity: string;
		kind: DocumentProcessingKind;
		status: DocumentProcessingStatus;
		lastError?: string | null;
	},
): Promise<void> {
	await store.query(
		"INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status,started_at,completed_at,last_error) VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7='processing' THEN now() ELSE NULL END,CASE WHEN $7='complete' THEN now() ELSE NULL END,$8) ON CONFLICT (tenant_id,brain_id,document_id,content_hash,model_identity,kind) DO UPDATE SET status=EXCLUDED.status,started_at=CASE WHEN EXCLUDED.status='processing' THEN now() ELSE NULL END,completed_at=CASE WHEN EXCLUDED.status='complete' THEN now() ELSE NULL END,last_error=EXCLUDED.last_error,updated_at=now()",
		[input.tenantId, input.brainId, input.documentId, input.contentHash, input.modelIdentity, input.kind, input.status, input.status === "failed" ? input.lastError ?? null : null],
	);
}

/** A failed attempt can update status only while it still owns its exact lease. */
export async function recordDocumentProcessingFailure(store:BrainStore,input:{job:{id:string;tenantId:string;attempts:number;maxAttempts:number};workerId:string;brainId:string;documentId:string;contentHash:string;modelIdentity:string;kind:DocumentProcessingKind;error:unknown}) {
 const permanent=Boolean(input.error&&typeof input.error==="object"&&"retryable" in input.error&&input.error.retryable===false);
 const status=permanent||input.job.attempts>=input.job.maxAttempts?"failed":"pending";
 await store.query("UPDATE brain_document_processing SET status=$7,last_error=$8,updated_at=now() WHERE tenant_id=$1 AND brain_id=$2 AND document_id=$3 AND content_hash=$4 AND model_identity=$5 AND kind=$6 AND EXISTS (SELECT 1 FROM brain_jobs WHERE id=$9 AND tenant_id=$1 AND status='running' AND worker_id=$10 AND attempts=$11)",[input.job.tenantId,input.brainId,input.documentId,input.contentHash,input.modelIdentity,input.kind,status,(input.error instanceof Error?input.error.message:"processing failed").slice(0,500),input.job.id,input.workerId,input.job.attempts]);
}
