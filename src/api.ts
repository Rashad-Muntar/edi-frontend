export type Role = 'employee' | 'org_admin'

export interface Membership {
  organization_id: string
  organization_name: string
  role: Role
}

export interface Profile {
  id: string
  full_name: string
  email: string
  is_super_admin: boolean
  active_organization_id: string | null
  active_organization_role: Role | null
  memberships: Membership[]
}

interface Session {
  access_token: string
  user: Profile
}

export interface Organization {
  id: string
  name: string
  slug: string
  is_active: boolean
}

export interface Member {
  user_id: string
  full_name: string
  email: string
  role: Role
  membership_active: boolean
  user_active: boolean
}

export interface Invitation {
  id: string
  email: string
  role: Role
  status: 'pending' | 'accepted' | 'rejected' | 'revoked' | 'expired'
  expires_at: string
}

export interface Page<T> {
  items: T[]
  total: number
  offset: number
  limit: number
}

interface ErrorBody {
  error?: { code?: string; message?: string; correlation_id?: string }
}

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly correlationId?: string

  constructor(status: number, body: ErrorBody) {
    super(body.error?.message || 'The request could not be completed.')
    this.status = status
    this.code = body.error?.code
    this.correlationId = body.error?.correlation_id
  }
}

// Vercel forwards this same-origin path so refresh cookies stay on the frontend origin.
const base = (import.meta.env.DEV ? import.meta.env.VITE_API_BASE_URL || '/api/v1' : '/api/v1')
  .replace(/\/+$/, '')
let session: Session | undefined
let sessionContext = 0
let refreshInProgress: Promise<Profile> | undefined

async function request<T>(
  path: string, method: string, body?: object, token?: string, format: 'json' | 'blob' = 'json',
): Promise<T> {
  const headers = new Headers({ Accept: format === 'blob' ? '*/*' : 'application/json' })
  if (token) headers.set('Authorization', 'Bearer ' + token)
  if (body) headers.set('Content-Type', body instanceof Blob ? body.type : 'application/json')

  let response: Response
  try {
    response = await fetch(base + path, {
      method, headers, credentials: 'include', cache: 'no-store',
      body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error('The EDI API is unreachable. Check the connection and try again.')
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as ErrorBody
    throw new ApiError(response.status, error)
  }
  if (response.status === 204) return undefined as T
  return (format === 'blob' ? await response.blob() : await response.json()) as T
}

function assertSessionContext(context: number): void {
  if (context !== sessionContext) throw new DOMException('Organization context changed.', 'AbortError')
}

function acceptSession(value: Session): Profile {
  if (session?.user.id !== value.user.id ||
      session?.user.active_organization_id !== value.user.active_organization_id) sessionContext++
  session = value
  return value.user
}

export function currentProfile(): Profile | undefined {
  return session?.user
}

export function refresh(): Promise<Profile> {
  if (!refreshInProgress) {
    const context = sessionContext
    refreshInProgress = request<Session>('/auth/refresh', 'POST')
      .then(value => {
        assertSessionContext(context)
        return acceptSession(value)
      })
      .catch((error: unknown) => {
        if (context === sessionContext && error instanceof ApiError && error.status === 401) {
          session = undefined
          sessionContext++
        }
        throw error
      })
      .finally(() => { refreshInProgress = undefined })
  }
  return refreshInProgress
}

export async function api<T>(
  path: string, method = 'GET', body?: object, format: 'json' | 'blob' = 'json',
): Promise<T> {
  if (!session) throw new ApiError(401, { error: { message: 'Your session has ended. Sign in again.' } })
  const context = sessionContext
  const token = session.access_token
  let result: T
  try {
    result = await request<T>(path, method, body, token, format)
  } catch (error) {
    assertSessionContext(context)
    if (!(error instanceof ApiError) || error.status !== 401) throw error
    if (session?.access_token === token) await refresh()
    assertSessionContext(context)
    if (!session) throw error
    result = await request<T>(path, method, body, session.access_token, format)
  }
  assertSessionContext(context)
  return result
}

export async function signIn(email: string, password: string): Promise<Profile> {
  return acceptSession(await request<Session>('/auth/login', 'POST', { email, password }))
}

export async function loadProfile(): Promise<Profile> {
  const user = await api<Profile>('/auth/me')
  if (session) acceptSession({ ...session, user })
  return user
}

export async function switchOrganization(organization_id: string): Promise<void> {
  await refreshInProgress
  // Discard reads and retries started in the previous workspace.
  sessionContext++
  acceptSession(await api<Session>('/auth/switch-organization', 'POST', { organization_id }))
}

export async function signOut(): Promise<void> {
  await refreshInProgress
  sessionContext++
  await api<void>('/auth/logout', 'POST')
  session = undefined
  sessionContext++
}

export interface InvitationPreview {
  organization_name: string
  role: Role
  existing_account: boolean
  terms: string
}

export function previewInvitation(org: string, token: string): Promise<InvitationPreview> {
  return request('/organizations/' + encodeURIComponent(org) + '/users/invitations/preview', 'POST', { token })
}

export function rejectInvitation(org: string, token: string): Promise<void> {
  return request('/organizations/' + encodeURIComponent(org) + '/users/invitations/reject', 'POST', { token })
}

export function acceptInvitation(org: string, body: object): Promise<Member> {
  return request('/organizations/' + encodeURIComponent(org) + '/users/invitations/accept', 'POST', body)
}

export type SearchMode = 'keyword' | 'semantic' | 'hybrid'

export interface SearchHit {
  document_id: string
  filename: string | null
  source_position: number
  page_number: number | null
  passage: string
}

export function searchDocuments(org: string, query: string, mode: SearchMode): Promise<{ items: SearchHit[] }> {
  return api('/organizations/' + encodeURIComponent(org) + '/search', 'POST', { query, mode })
}

export interface QuestionCitation {
  document_id: string
  filename: string | null
  source_position: number
  page_number: number | null
  quote: string
}

export interface QuestionAnswer {
  status: 'answered' | 'insufficient_evidence'
  answer: string
  citations: QuestionCitation[]
}

export function askDocumentQuestion(org: string, question: string): Promise<QuestionAnswer> {
  return api('/organizations/' + encodeURIComponent(org) + '/questions', 'POST', { question })
}

export interface ConversationSummary {
  id: string
  created_at: string
}

export interface SavedTurn {
  id: string
  question: string
  created_at: string
  response: QuestionAnswer | null
}

export interface ConversationPage<T> {
  items: T[]
  offset: number
  limit: number
}

export type ConversationHistory = ConversationSummary & ConversationPage<SavedTurn>

function conversationsPath(org: string): string {
  return '/organizations/' + encodeURIComponent(org) + '/conversations'
}

function paginationQuery(offset: number, limit: number): string {
  return '?limit=' + limit + '&offset=' + offset
}

export function listConversations(org: string, offset: number, limit: number): Promise<ConversationPage<ConversationSummary>> {
  return api(conversationsPath(org) + paginationQuery(offset, limit))
}

export function startConversation(org: string): Promise<ConversationSummary> {
  return api(conversationsPath(org), 'POST')
}

export function getConversation(org: string, id: string, offset: number, limit: number): Promise<ConversationHistory> {
  return api(conversationsPath(org) + '/' + encodeURIComponent(id) + paginationQuery(offset, limit))
}

export function saveConversationQuestion(org: string, id: string, question: string): Promise<SavedTurn> {
  return api(conversationsPath(org) + '/' + encodeURIComponent(id) + '/questions', 'POST', { question })
}

export interface EvaluationDataset {
  version: string
  digest: string
  documents: { id: string; title: string; restricted: boolean }[]
  questions: {
    id: string
    question: string
    category: string
    difficulty: string
    expected: 'answer' | 'abstain'
  }[]
  human_review: { status: string; sample: string[] }
}

export interface EvaluationRun {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  failure_code: string | null
  dataset_version: string
  config_version: string
  created_at: string
  configuration: {
    cutoffs: number[]
    strategies: Record<string, { chunk_size: number; overlap: number; indexed_chunks?: number }>
    embedding: { model: string; revision: string; dimensions: number; device: string }
    generation: {
      model: string
      digest?: string
      quantization?: string | null
      loaded_model_bytes?: number | null
      vram_bytes?: number | null
    }
    runner?: { platform: string; logical_cpus: number | null; python: string }
    dataset_digest: string
    cost_method: string
    scoring: string
  }
}

type EvaluationMetric = 'correct' | 'completeness' | 'faithful' | 'citation_validity' |
  'abstention_correct' | 'authorization_ok' | 'input_tokens' | 'output_tokens' |
  'runner_cpu_ms' | 'provider_cost_usd' | 'p50_latency_ms' | 'p95_latency_ms'

interface EvaluationSummary extends Record<EvaluationMetric, number | null> {
  retrieval: Record<string, { precision: number | null; recall: number | null }>
  completed: number
  failed: number
  pending: number
}

export interface EvaluationCase {
  strategy: string
  question_id: string
  status: 'pending' | 'completed' | 'failed'
  result: {
    correct?: boolean
    latency_ms?: number
    retrieval_ms?: number
    answer_stage_ms?: number
    failure_code?: string
  } | null
}

export interface EvaluationDetail extends EvaluationRun {
  summaries: Record<string, EvaluationSummary>
  cases: EvaluationCase[]
}

function evaluationsPath(org: string): string {
  return '/organizations/' + encodeURIComponent(org) + '/evaluations'
}

export function getEvaluationDataset(org: string): Promise<EvaluationDataset> {
  return api(evaluationsPath(org) + '/dataset')
}

export interface PlaygroundResult {
  chunks: (SearchHit & { rank: number; chunk_position: number; source_start: number; source_end: number })[]
  response: QuestionAnswer
}

export function getPlaygroundPrompts(org: string): Promise<string[]> {
  return api(evaluationsPath(org) + '/playground')
}

export function askPlayground(org: string, question: string): Promise<PlaygroundResult> {
  return api(evaluationsPath(org) + '/playground', 'POST', { question })
}

export function listEvaluationRuns(org: string, offset: number, limit: number): Promise<EvaluationRun[]> {
  return api(evaluationsPath(org) + '/runs' + paginationQuery(offset, limit))
}

export function startEvaluationRun(org: string, cutoffs: number[]): Promise<{ id: string }> {
  return api(evaluationsPath(org) + '/runs', 'POST', { cutoffs })
}

export function getEvaluationRun(org: string, id: string): Promise<EvaluationDetail> {
  return api(evaluationsPath(org) + '/runs/' + encodeURIComponent(id))
}
