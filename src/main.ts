import './style.css'
import {
  acceptInvitation, api, ApiError, askDocumentQuestion, askPlayground, currentProfile, loadProfile, refresh,
  getConversation, getEvaluationDataset, getEvaluationRun, getPlaygroundPrompts, listConversations, listEvaluationRuns,
  previewInvitation, rejectInvitation, saveConversationQuestion, startEvaluationRun,
  searchDocuments, signIn, signOut, startConversation, switchOrganization,
} from './api'
import type {
  ConversationHistory, ConversationPage, ConversationSummary, EvaluationDataset, EvaluationDetail,
  EvaluationRun, Invitation, InvitationPreview,
  Member, Organization, Page, PlaygroundResult, Profile, QuestionAnswer, Role, SearchHit, SearchMode,
} from './api'

const root = document.querySelector<HTMLElement>('#app')!
const pageSize = 20
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
let renderId = 0
let busy = false
let switchingOrganization = false
let renderedHash = ''
let statusTimer: number | undefined
let notice = ''
let invitationLink: { action: 'accept' | 'reject'; org: string; token: string } | undefined
let invitationPreview: InvitationPreview | undefined
let invitationStep: 'confirm' | 'password' | 'accepted' | 'rejected' = 'confirm'

function readInvitationLink(): void {
  invitationLink = undefined
  invitationPreview = undefined
  invitationStep = 'confirm'
  const [path, query] = location.hash.slice(1).split('?')
  const action = path === 'invitation/accept' ? 'accept' : path === 'invitation/reject' ? 'reject' : null
  if (!action || !query) return
  const params = new URLSearchParams(query)
  const org = params.get('org') ?? ''
  const token = params.get('token') ?? ''
  history.replaceState(null, '', '#' + path)
  if (uuid.test(org) && /^[A-Za-z0-9_-]{64}$/.test(token)) invitationLink = { action, org, token }
}

function escape(value: string | number): string {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]!)
}

function pageOffset(value: string | null): number {
  const offset = Number(value)
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
}

function route() {
  const [path, query] = location.hash.slice(1).split('?')
  const [page = '', org = '', documentId = ''] = path.split('/')
  const params = new URLSearchParams(query)
  return { page, org, documentId, offset: pageOffset(params.get('offset')), params }
}
function go(path: string): void {
  if (location.hash === '#' + path) void render()
  else location.hash = path
}

function roleName(role: Role | null): string {
  return role === 'org_admin' ? 'Organization admin' : role === 'employee' ? 'Employee' : 'No active membership'
}

function organizationPath(org: string): string {
  return '/organizations/' + encodeURIComponent(org)
}

function canManage(profile: Profile, org: string): boolean {
  return profile.is_super_admin || profile.memberships.some(item => item.organization_id === org && item.role === 'org_admin')
}

function nav(path: string, label: string): string {
  const selected = location.hash.split('?')[0] === '#' + path || (!location.hash && path === 'account')
  return `<a href="#${path}"${selected ? ' aria-current="page"' : ''}>${label}</a>`
}

function frame(title: string, body: string, profile?: Profile): void {
  renderedHash = location.hash
  document.title = title + ' | EDI'
  const adminOrg = profile?.active_organization_id
  const workspace = profile?.memberships.find(item => item.organization_id === adminOrg)
  root.innerHTML = `
    <header class="top">
      <a class="brand" href="#${profile ? 'account' : 'sign-in'}" aria-label="EDI home">
        <span class="mark" aria-hidden="true"><i></i><i></i><i></i></span><span>EDI</span>
      </a>
      ${profile ? `<nav aria-label="Account navigation">
        ${nav('account', 'Account')}
        ${adminOrg && profile.memberships.some(item => item.organization_id === adminOrg)
          ? nav('documents/' + escape(adminOrg), 'Documents')
            + nav('search/' + escape(adminOrg), 'Search') + nav('questions/' + escape(adminOrg), 'Ask a question')
            + nav('conversations/' + escape(adminOrg), 'Conversations') : ''}
        ${adminOrg && canManage(profile, adminOrg) ? nav('members/' + escape(adminOrg), 'Members') : ''}
        ${profile.is_super_admin && adminOrg ? nav('evaluations/' + escape(adminOrg), 'Evaluations') : ''}
        ${profile.is_super_admin ? nav('organizations', 'Organizations') : ''}
      </nav><form data-action="logout" class="logout"><button class="quiet" type="submit">Sign out</button></form>`
      : `<nav aria-label="Account access">${nav('sign-in', 'Sign in')}</nav>`}
    </header>
    <main id="main" class="${profile ? 'workspace' : 'access'}" aria-busy="${busy}">
      <section class="${profile ? 'workspace-content' : 'access-card'}">
        ${workspace ? `<p class="workspace-label">Organization: <strong>${escape(workspace.organization_name)}</strong></p>` : ''}
        <h1 tabindex="-1">${escape(title)}</h1>
        <p id="status" class="status" role="status">${escape(notice)}</p>
        <p id="error" class="error" role="alert" hidden></p>
        ${body}
      </section>
    </main>`
  notice = ''
  root.querySelector('h1')?.focus()
}

function showError(error: unknown): void {
  const target = root.querySelector<HTMLElement>('#error')
  if (!target) return
  const ref = error instanceof ApiError && error.correlationId ? ' Reference ' + error.correlationId + '.' : ''
  target.textContent = (error instanceof Error ? error.message : 'The request could not be completed.') + ref
  target.hidden = false
}

function signInPage(): string {
  return `<form data-action="login" class="form-stack">
    <label>Email address<input name="email" type="email" autocomplete="username" required autofocus></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" maxlength="256" required></label>
    <button type="submit">Sign in</button>
  </form>`
}

function invitationPage(invite: InvitationPreview, action: 'accept' | 'reject'): string {
  const organization = escape(invite.organization_name)
  if (invitationStep === 'password') {
    return `<p>Finish accepting the invitation to <strong>${organization}</strong>.</p>
      <form data-action="accept" class="form-stack">
        ${invite.existing_account ? '' : '<label>Full name<input name="name" autocomplete="name" maxlength="200" required></label>'}
        <label>${invite.existing_account ? 'Current password' : 'Choose password'}
          <input name="password" type="password" autocomplete="${invite.existing_account ? 'current-password' : 'new-password'}"
            minlength="${invite.existing_account ? 1 : 10}" maxlength="256" required></label>
        ${invite.existing_account ? '<p class="hint">Use your existing EDI account password.</p>' :
          '<label>Confirm password<input name="confirmation" type="password" autocomplete="new-password" minlength="10" maxlength="256" required></label><p class="hint">Use at least 10 characters.</p>'}
        <button type="submit">Finish acceptance</button>
      </form>`
  }
  if (action === 'reject') {
    return `<p>Confirm that you want to decline the invitation from <strong>${organization}</strong>.</p>
      <form data-action="reject-invitation" class="form-stack">
        <button type="submit" class="danger">Confirm rejection</button>
      </form>`
  }
  return `<p><strong>${organization}</strong> invited you to join EDI as ${roleName(invite.role).toLowerCase()}.</p>
    <form data-action="invitation-terms" class="form-stack">
      <fieldset><legend>Terms of access</legend><p>${escape(invite.terms)}</p>
        <label class="checkbox"><input type="checkbox" name="terms" required>I agree to the terms of access.</label>
      </fieldset>
      <button type="submit">Confirm acceptance</button>
    </form>`
}

async function renderInvitation(id: number): Promise<void> {
  if (invitationStep === 'accepted' || invitationStep === 'rejected') {
    const accepted = invitationStep === 'accepted'
    frame(accepted ? 'Invitation accepted' : 'Invitation rejected', accepted
      ? '<p>Your organization access is ready.</p><a href="#sign-in">Return to EDI</a>'
      : '<p>The invitation is closed.</p><a href="#sign-in">Return to EDI</a>')
    return
  }
  const link = invitationLink
  if (!link) {
    frame('Invitation link required', '<p>Open the Accept or Reject link from your invitation email.</p>')
    return
  }
  const title = link.action === 'reject' ? 'Reject invitation'
    : invitationStep === 'password' ? 'Set up access' : 'Accept invitation'
  if (invitationPreview) {
    frame(title, invitationPage(invitationPreview, link.action))
    return
  }
  frame(title, '<p>Checking your invitation…</p>')
  try {
    const preview = await previewInvitation(link.org, link.token)
    if (id !== renderId) return
    invitationPreview = preview
    frame(title, invitationPage(preview, link.action))
  } catch (error) {
    if (id !== renderId) return
    const unavailable = error instanceof ApiError && error.status === 404
    frame(unavailable ? 'Invitation unavailable' : title,
      unavailable ? '<a href="#sign-in">Return to EDI</a>' : '<button type="button" data-reload>Try again</button>')
    showError(error)
  }
}
function accountPage(profile: Profile): string {
  const active = profile.memberships.find(item => item.organization_id === profile.active_organization_id)
  const options = profile.memberships.map(item => `<option value="${escape(item.organization_id)}"
    ${item === active ? 'selected' : ''}>${escape(item.organization_name)}</option>`).join('')
  return `<section class="panel">
    <h2>${escape(profile.full_name)}</h2><p class="muted">${escape(profile.email)}</p>
    <dl class="details">
      ${profile.is_super_admin ? '<div><dt>Platform role</dt><dd>Platform super admin</dd></div>' : ''}
      <div><dt>Active organization</dt><dd>${escape(active?.organization_name ?? profile.active_organization_id ?? 'None selected')}</dd></div>
      <div><dt>Organization role</dt><dd>${roleName(profile.active_organization_role)}</dd></div>
    </dl>
    ${options ? `<form data-action="switch" class="inline-form">
      <label>Organization<select name="org">${options}</select></label><button type="submit">Switch organization</button>
    </form>` : ''}
  </section>`
}

function roleSelect(role: Role = 'employee'): string {
  return `<label>Role<select name="role">
    <option value="employee"${role === 'employee' ? ' selected' : ''}>Employee</option>
    <option value="org_admin"${role === 'org_admin' ? ' selected' : ''}>Organization admin</option>
  </select></label>`
}

function paginate(path: string, result: Page<unknown>): string {
  const { offset, limit, total } = result
  const separator = path.includes('?') ? '&amp;' : '?'
  if (total <= limit && offset === 0) return ''
  return `<nav class="pagination" aria-label="Result pages">
    ${offset > 0 ? `<a href="#${path}${separator}offset=${Math.max(offset - limit, 0)}">Previous</a>` : ''}
    <span>${result.items.length ? offset + 1 : 0}–${result.items.length ? offset + result.items.length : 0} of ${total}</span>
    ${offset + limit < total ? `<a href="#${path}${separator}offset=${offset + limit}">Next</a>` : ''}
  </nav>`
}

function orgNav(org: string, name: string): string {
  return `<p class="muted">${escape(name)}</p><nav class="tabs" aria-label="Organization access">
    ${nav('members/' + escape(org), 'Members')}${nav('invitations/' + escape(org), 'Invitations')}</nav>`
}

function membersPage(org: string, name: string, result: Page<Member>, superAdmin: boolean): string {
  return orgNav(org, name) + `
    <details class="panel"><summary>Add member</summary>
      <form data-action="add-member" class="form-grid">
        <label>Email address<input name="email" type="email" required></label>
        <label>Full name<input name="name" maxlength="200" required></label>
        ${roleSelect()}
        <label>${superAdmin ? 'Initial password for a new account' : 'Initial password'}<input name="password"
          type="password" autocomplete="new-password" minlength="10" maxlength="256" ${superAdmin ? '' : 'required'}></label>
        <button type="submit">Add member</button>
      </form>
    </details>
    <section class="panel"><h2>Organization members</h2>
      ${result.items.map(member => `
        <details class="record">
          <summary><strong>${escape(member.full_name)}</strong> <span>${escape(member.email)}</span>
            <span>${roleName(member.role)} · ${member.membership_active && member.user_active ? 'Active' : 'Inactive'}</span>
          </summary>
          <form data-action="update-member" data-id="${escape(member.user_id)}" class="form-grid">
            <label>Full name<input name="name" value="${escape(member.full_name)}" maxlength="200" required></label>
            ${roleSelect(member.role)}
            <label>Membership status<select name="active">
              <option value="true"${member.membership_active ? ' selected' : ''}>Active</option>
              <option value="false"${member.membership_active ? '' : ' selected'}>Inactive</option>
            </select></label>
            <button type="submit">Save member</button>
          </form>
          ${member.membership_active ? `<form data-action="deactivate-member" data-id="${escape(member.user_id)}">
            <button class="danger" type="submit">Deactivate membership</button></form>` : ''}
        </details>`).join('') || '<p>No members found.</p>'}
      ${paginate('members/' + escape(org), result)}
    </section>`
}

function invitationsPage(org: string, name: string, result: Page<Invitation>): string {
  return orgNav(org, name) + `
    <section class="panel"><h2>Invite a member</h2>
      <form data-action="invite" class="form-grid">
        <label>Email address<input name="email" type="email" required></label>${roleSelect()}
        <button type="submit">Create invitation</button>
      </form>
    </section>
    <section class="panel"><h2>Invitations</h2>
      ${result.items.map(item => `<article class="record">
        <div><strong>${escape(item.email)}</strong><p>${roleName(item.role)} · ${escape(item.status)} · Expires ${escape(new Date(item.expires_at).toLocaleDateString())}</p></div>
        ${item.status === 'pending' ? `<form data-action="revoke" data-id="${escape(item.id)}">
           <button type="submit" class="danger">Revoke invitation</button></form>` : ''}
      </article>`).join('') || '<p>No invitations found.</p>'}
      ${paginate('invitations/' + escape(org), result)}
    </section>`
}

function orgFields(name = '', slug = ''): string {
  return `<label>Organization name<input name="name" required minlength="2" maxlength="200" value="${escape(name)}"></label>
    <label>Slug<input name="slug" required minlength="2" maxlength="100" pattern="[a-z0-9]+(?:\\-[a-z0-9]+)*" value="${escape(slug)}"></label>`
}

function organizationsPage(result: Page<Organization>, profile: Profile): string {
  return `<details class="panel"><summary>Create organization</summary>
    <form data-action="create-org" class="form-grid">
      ${orgFields()}
      <fieldset class="form-grid"><legend>Initial administrator (optional)</legend>
        <label>Email address<input name="adminEmail" type="email"></label>
        <label>Full name<input name="adminName" maxlength="200"></label>
        <label>Initial password<input name="adminPassword" type="password" minlength="10" maxlength="256" autocomplete="new-password"></label>
      </fieldset><button type="submit">Create organization</button>
    </form>
  </details><section class="panel"><h2>Platform organizations</h2>
    ${result.items.map(org => `<details class="record">
      <summary><strong>${escape(org.name)}</strong> <span>${escape(org.slug)}</span>
        <span>${org.is_active ? 'Active' : 'Inactive'}${profile.active_organization_id === org.id ? ' · Current' : ''}</span></summary>
      <form data-action="update-org" data-id="${escape(org.id)}" class="form-grid">
        ${orgFields(org.name, org.slug)}
        <label>Status<select name="active"><option value="true"${org.is_active ? ' selected' : ''}>Active</option>
          <option value="false"${org.is_active ? '' : ' selected'}>Inactive</option></select></label>
        <button type="submit">Save organization</button>
      </form>
      ${org.is_active ? `<div class="org-actions"><a href="#members/${escape(org.id)}">Manage members</a>
        <a href="#evaluations/${escape(org.id)}">Evaluations</a>
        <form data-action="switch" data-id="${escape(org.id)}"><button type="submit" class="quiet">Switch to organization</button></form></div>` : ''}
    </details>`).join('') || '<p>No organizations found.</p>'}
    ${paginate('organizations', result)}
  </section>`
}

const documentStates = {
  uploaded: 'Uploaded', queued: 'Queued', processing: 'Processing',
  indexed: 'Indexed', failed: 'Failed', deleted: 'Deleted',
} as const
type DocumentStatus = keyof typeof documentStates
interface DocumentRecord {
  id: string
  uploader_id: string
  original_filename?: string
  content_type?: string
  size_bytes?: number
  status: DocumentStatus
  created_at: string
  deleted_at?: string
}
interface DocumentGrants extends Omit<Page<string>, 'items'> {
  user_ids: string[]
}

function documentStatus(value: string | null): value is DocumentStatus {
  return value !== null && Object.hasOwn(documentStates, value)
}

function documentSize(bytes: number | undefined): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return bytes + ' B'
  const mb = bytes >= 1024 * 1024
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
    bytes / (mb ? 1024 * 1024 : 1024),
  ) + (mb ? ' MB' : ' KB')
}

function documentLibrary(org: string, name: string, documents: Page<DocumentRecord>, filter: string, admin: boolean): string {
  const path = 'documents/' + escape(org)
  const filtered = filter ? path + '?status=' + escape(filter) : path
  return `<div class="document-toolbar"><p class="muted">${escape(name)}</p>
    <div class="document-actions">
      ${admin ? `<a href="#processing/${escape(org)}">Processing jobs</a>` : ''}
      <button type="button" data-reload class="quiet">Refresh library</button>
      <a class="button-link" href="#document-upload/${escape(org)}">Upload document</a>
    </div></div>
    <section class="panel">
      <form data-action="filter-documents" class="inline-form">
        <label>Status<select name="status">
          <option value="">All active documents</option>
          ${Object.entries(documentStates).map(([value, label]) =>
            `<option value="${value}"${filter === value ? ' selected' : ''}>${label}</option>`).join('')}
        </select></label><button type="submit" class="quiet">Apply filter</button>
      </form>
      ${documents.items.length ? `<ul class="document-list">
        ${documents.items.map(document => `<li class="document-row">
          <div><a href="#document/${escape(org)}/${escape(document.id)}">${escape(document.original_filename ?? 'Deleted document')}</a>
            <p class="muted">${escape(new Date(document.created_at).toLocaleString())}
            ${document.size_bytes === undefined ? '' : ' · ' + documentSize(document.size_bytes)}</p></div>
          <span class="document-state" data-status="${document.status}">${documentStates[document.status]}</span>
        </li>`).join('')}
      </ul>` : '<p class="document-empty">No documents match this view.</p>'}
      ${paginate(filtered, documents)}
    </section>`
}

function documentUpload(org: string, name: string): string {
  return `<p class="muted">${escape(name)}</p><p><a href="#documents/${escape(org)}">Back to documents</a></p>
    <section class="panel document-upload"><form data-action="upload-document" class="form-stack">
      <label>Original file<input name="file" type="file" accept=".pdf,.docx" aria-describedby="file-help" required></label>
      <p id="file-help" class="hint">Choose one PDF or DOCX up to 25 MB. Only you can read it until access is granted.</p>
      <button type="submit">Upload document</button>
    </form></section>`
}

function documentDetails(org: string, document: DocumentRecord, profile: Profile, admin: boolean): string {
  const deleted = document.status === 'deleted'
  const owner = document.uploader_id === profile.id
  const filename = document.original_filename ?? 'Deleted document'
  const documentPath = escape(org) + '/' + escape(document.id)
  return `<p><a href="#documents/${escape(org)}">Back to documents</a></p>
    <section class="panel"><h2>${escape(filename)}</h2>
      <dl class="details">
        <div><dt>Status</dt><dd><span class="document-state" data-status="${document.status}">${documentStates[document.status]}</span></dd></div>
        <div><dt>Uploaded</dt><dd>${escape(new Date(document.created_at).toLocaleString())}</dd></div>
        ${deleted ? `<div><dt>Deleted</dt><dd>${escape(document.deleted_at ? new Date(document.deleted_at).toLocaleString() : '—')}</dd></div>` :
          `<div><dt>Original format</dt><dd>${document.content_type === 'application/pdf' ? 'PDF' : 'DOCX'}</dd></div>
          <div><dt>Original size</dt><dd>${documentSize(document.size_bytes)}</dd></div>`}
      </dl>
      ${document.status === 'failed' ? '<p>Processing failed. The original is still available to users with read access.</p>' : ''}
      ${pendingDocument(document.status) ? '<p class="hint">Status updates automatically while this page is open.</p>' : ''}
      ${!deleted && admin && !owner ? '<p class="hint">Downloading another member’s original requires an explicit read grant.</p>' : ''}
      <div class="document-actions">
        ${!deleted ? `<form data-action="download-document" data-filename="${escape(filename)}">
          <button type="submit">Download original</button></form>` : ''}
        ${!deleted && admin ? `<a href="#document-access/${documentPath}">Manage access</a>` : ''}
        ${owner || admin ? deleted
          ? '<form data-action="cleanup-document"><button type="submit" class="quiet">Retry original file removal</button></form>'
          : `<a class="danger-link" href="#document-delete/${documentPath}">Delete document</a>` : ''}
        ${admin && !deleted ? `<a href="#processing/${escape(org)}">Processing jobs</a>` : ''}
        ${admin && document.status === 'uploaded'
          ? '<form data-action="queue-document"><button type="submit" class="quiet">Queue for processing</button></form>' : ''}
        ${!deleted ? '<button type="button" data-reload class="quiet">Refresh status</button>' : ''}
      </div>
    </section>`
}

function confirmDocumentDeletion(org: string, record: DocumentRecord): string {
  const back = 'document/' + escape(org) + '/' + escape(record.id)
  const name = escape(record.original_filename ?? 'document')
  return `<section class="panel">
    <p>Delete <strong>${name}</strong> and remove its stored original, access grants, and searchable content?</p>
    <p>Deletion cannot be undone.</p>
    <div class="document-actions">
      <form data-action="delete-document"><button type="submit" class="danger">Confirm deletion</button></form>
      <a href="#${back}">Cancel</a>
    </div>
  </section>`
}

const jobStates = {
  queued: 'Queued', processing: 'Processing', succeeded: 'Succeeded', failed: 'Failed',
} as const
type JobStatus = keyof typeof jobStates
interface ProcessingJob {
  id: string
  document_id: string
  status: JobStatus
  attempts: number
  failure_code: string | null
  failure_message: string | null
  can_retry: boolean
  created_at: string
  updated_at: string
}

function isJobStatus(value: string | null): value is JobStatus {
  return value !== null && Object.hasOwn(jobStates, value)
}

function pendingDocument(status: DocumentStatus): boolean {
  return status === 'uploaded' || status === 'queued' || status === 'processing'
}

function processingPath(org: string): string {
  return organizationPath(org) + '/ingestion/jobs'
}

function processingList(org: string, name: string, jobs: Page<ProcessingJob>, filter: string): string {
  const href = 'processing/' + escape(org)
  return `<p class="muted">${escape(name)}</p><p><a href="#documents/${escape(org)}">Back to documents</a></p>
    <section class="panel">
      <form data-action="filter-jobs" class="inline-form">
        <label>Job status<select name="status"><option value="">All jobs</option>
          ${Object.entries(jobStates).map(([key, label]) =>
            `<option value="${key}"${filter === key ? ' selected' : ''}>${label}</option>`).join('')}
        </select></label>
        <button type="submit" class="quiet">Apply filter</button>
        <button type="button" data-reload class="quiet">Refresh jobs</button>
      </form>
      ${jobs.items.length ? `<ul class="document-list">${jobs.items.map(job => `
        <li class="document-row" data-document="${escape(job.document_id)}"><div>
          <a href="#processing-job/${escape(org)}/${escape(job.id)}">Job ${escape(job.id)}</a>
          <p><a href="#document/${escape(org)}/${escape(job.document_id)}">View document</a></p>
          <p class="muted">${escape(new Date(job.updated_at).toLocaleString())} · ${job.attempts} attempts</p>
          ${job.failure_message ? `<p>${escape(job.failure_message)}</p>` : ''}
        </div><span class="document-state" data-status="${job.status === 'succeeded' ? 'indexed' : job.status}">${jobStates[job.status]}</span></li>
      `).join('')}</ul>` : '<p class="document-empty">No jobs match this view.</p>'}
      ${paginate(filter ? href + '?status=' + escape(filter) : href, jobs)}
    </section>`
}

function processingDetails(org: string, job: ProcessingJob, source: DocumentRecord): string {
  const original = escape(source.original_filename ?? 'Document')
  return `<p><a href="#processing/${escape(org)}">Back to processing jobs</a></p>
    <section class="panel"><h2>${original}</h2>
      <p><a href="#document/${escape(org)}/${escape(job.document_id)}">View document details</a></p>
      <dl class="details">
        <div><dt>Processing status</dt><dd><span class="document-state" data-status="${job.status === 'succeeded' ? 'indexed' : job.status}">${jobStates[job.status]}</span></dd></div>
        <div><dt>Attempts</dt><dd>${job.attempts}</dd></div>
        <div><dt>Last updated</dt><dd>${escape(new Date(job.updated_at).toLocaleString())}</dd></div>
        ${job.failure_code ? `<div><dt>Failure code</dt><dd>${escape(job.failure_code)}</dd></div>` : ''}
      </dl>
      ${job.failure_message ? `<p>${escape(job.failure_message)}</p>` : ''}
      <div class="document-actions">
        ${job.can_retry ? '<form data-action="retry-job"><button type="submit">Retry processing</button></form>' : ''}
        ${job.status === 'succeeded' ? '<form data-action="reprocess-job"><button type="submit" class="quiet">Reprocess document</button></form>' : ''}
        <button type="button" data-reload class="quiet">Refresh status</button>
      </div>
    </section>`
}

function followStatus(id: number, status: string, readStatus: () => Promise<string>): void {
  statusTimer = window.setTimeout(async () => {
    if (id !== renderId) return
    if (busy || document.hidden) {
      followStatus(id, status, readStatus)
      return
    }
    try {
      const latest = await readStatus()
      if (id !== renderId) return
      if (latest !== status && !busy) void render()
      else followStatus(id, status, readStatus)
    } catch (error) {
      if (id !== renderId) return
      if (error instanceof ApiError && (error.status === 401 || error.status === 404)) {
        if (!busy) void render()
        else followStatus(id, status, readStatus)
      } else {
        showError(error)
      }
    }
  }, 5000)
}
function documentAccess(
  org: string, document: DocumentRecord, grants: DocumentGrants, members: Page<Member>,
): string {
  const id = escape(document.id)
  const path = 'document-access/' + escape(org) + '/' + id
  const names = new Map(members.items.map(member => [member.user_id, member]))
  const candidates = members.items.filter(member => member.user_id !== document.uploader_id
    && member.membership_active && member.user_active && !grants.user_ids.includes(member.user_id))
  return `<p><a href="#document/${escape(org)}/${id}">Back to document</a></p>
    <p>${escape(document.original_filename ?? 'Document')}</p>
    <section class="panel"><h2>Grant read access</h2>
      <p>Grants let active members in this organization find the document and download its original.</p>
      ${candidates.length ? `<form data-action="grant-document" class="inline-form">
        <label>Organization member<select name="member" required>
          <option value="">Select a member</option>
          ${candidates.map(member => `<option value="${escape(member.user_id)}">${escape(member.full_name)} · ${escape(member.email)}</option>`).join('')}
        </select></label><button type="submit">Grant access</button></form>` : '<p>No eligible members on this page.</p>'}
      ${members.total > members.limit || members.offset ? `<nav class="pagination" aria-label="Member pages">
        ${members.offset ? `<a href="#${path}?members=${Math.max(0, members.offset - members.limit)}&amp;offset=${grants.offset}">Previous members</a>` : ''}
        ${members.offset + members.limit < members.total ? `<a href="#${path}?members=${members.offset + members.limit}&amp;offset=${grants.offset}">Next members</a>` : ''}
      </nav>` : ''}
    </section>
    <section class="panel"><h2>Current read grants</h2>
      <p>The uploader has access through document ownership. An inactive member cannot use a grant.</p>
      ${grants.user_ids.map(userId => {
        const member = names.get(userId)
        const label = member ? member.full_name + ' · ' + member.email : 'Member ID ' + userId
        return `<article class="record">
          <div><strong>${escape(label)}</strong>
            ${member && (!member.membership_active || !member.user_active) ? '<p class="hint">Inactive membership or account</p>' : ''}
          </div>
          <form data-action="revoke-document" data-id="${escape(userId)}" data-member="${escape(label)}">
            <button type="submit" class="danger">Revoke access</button>
          </form></article>`
      }).join('') || '<p>No explicit read grants.</p>'}
      ${paginate(path + '?members=' + members.offset, { ...grants, items: grants.user_ids })}
    </section>`
}

function uploadFile(file: FormDataEntryValue | null): { name: string; body: Blob } {
  if (!(file instanceof File) || !file.name || file.size === 0) throw new Error('Choose a nonempty PDF or DOCX file.')
  const name = file.name
  const lower = name.toLowerCase()
  const mime = lower.endsWith('.pdf') ? 'application/pdf' : lower.endsWith('.docx')
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : ''
  if (!mime) throw new Error('Choose a PDF or DOCX file.')
  if (file.size > 25 * 1024 * 1024) throw new Error('The file exceeds the 25 MB upload limit.')
  return { name, body: file.slice(0, file.size, mime) }
}

function saveOriginal(file: Blob, filename: string): void {
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function searchPage(): string {
  return `<section class="panel search-panel">
    <form data-action="search-documents">
      <fieldset class="search-fields">
        <legend class="visually-hidden">Search documents</legend>
        <label>Search query<input name="query" type="search" maxlength="1024" required
          aria-describedby="search-help" autocomplete="off"></label>
        <label>Search mode<select name="mode">
          <option value="hybrid">Hybrid</option>
          <option value="keyword">Keyword</option>
          <option value="semantic">Semantic</option>
        </select></label>
        <button type="submit">Search</button>
      </fieldset>
      <p id="search-help" class="hint">Keyword mode supports exact phrases in quotation marks and the OR operator.</p>
    </form>
  </section>
  <div id="search-results" aria-live="polite" aria-atomic="true"></div>`
}

function searchResults(org: string, hits: SearchHit[]): string {
  if (!hits.length) return '<section class="panel"><p>No matching passages found.</p></section>'
  return `<section class="panel" aria-labelledby="results-title">
    <h2 id="results-title">${hits.length} ${hits.length === 1 ? 'passage' : 'passages'}</h2>
    <ol class="search-results">${hits.map(hit => `
      <li class="search-hit">
        <h3><a href="#document/${escape(org)}/${escape(hit.document_id)}">${escape(hit.filename ?? 'Source document')}</a></h3>
        <p class="hint">${hit.page_number == null ? 'Text block ' + hit.source_position : 'Page ' + hit.page_number}</p>
        <p class="search-passage">${escape(hit.passage)}</p>
      </li>`).join('')}</ol>
  </section>`
}

function isSearchMode(value: string): value is SearchMode {
  return value === 'keyword' || value === 'semantic' || value === 'hybrid'
}
function questionForm(saved = false): string {
  return `<section class="panel question-panel">
    <form data-action="${saved ? 'save-conversation-question' : 'ask-document-question'}">
      <fieldset class="question-fields">
        <legend class="visually-hidden">Ask about documents</legend>
        <label>Question<textarea name="question" maxlength="512" rows="3" required
          aria-describedby="question-help"></textarea></label>
        <p id="question-help" class="hint">Ask about documents you can access in this organization.</p>
        <button type="submit">${saved ? 'Ask and save' : 'Ask question'}</button>
      </fieldset>
    </form>
  </section>`
}

function questionPage(): string {
  return questionForm() + '<div id="question-result" aria-live="polite"></div>'
}

function questionResult(org: string, response: QuestionAnswer, turnId?: string): string {
  const heading = turnId ? 'h4' : 'h2'
  const sourceHeading = turnId ? 'h5' : 'h3'
  const answerId = turnId ? 'answer-' + escape(turnId) : 'answer-title'
  const sourcesId = turnId ? 'sources-' + escape(turnId) : 'citations-title'
  if (response.status === 'insufficient_evidence') {
    return `<section class="panel" aria-labelledby="${answerId}">
      <${heading} id="${answerId}">Insufficient evidence</${heading}>
      <p>${escape(response.answer)}</p>
    </section>`
  }
  return `<section class="panel" aria-labelledby="${answerId}">
    <${heading} id="${answerId}">Answer</${heading}>
    <p class="hint">AI-selected excerpts from the cited documents</p>
    <p class="answer-text">${escape(response.answer)}</p>
    <${sourceHeading} id="${sourcesId}">Source citations</${sourceHeading}>
    <ol class="answer-sources" aria-labelledby="${sourcesId}">${response.citations.map(citation => `
      <li class="answer-source">
        <a href="#document/${escape(org)}/${escape(citation.document_id)}">${escape(citation.filename ?? 'Source document')}</a>
        <p class="hint">${citation.page_number == null ? 'Text block ' + citation.source_position : 'Page ' + citation.page_number}</p>
        <blockquote>${escape(citation.quote)}</blockquote>
      </li>`).join('')}</ol>
  </section>`
}

function historyPagination<T>(path: string, page: ConversationPage<T>, label: string): string {
  const older = page.items.length > pageSize
  if (page.offset === 0 && !older) return ''
  return `<nav class="pagination" aria-label="${label}">
    ${page.offset > 0 ? `<a href="#${path}?offset=${Math.max(0, page.offset - pageSize)}">Newer</a>` : ''}
    ${older ? `<a href="#${path}?offset=${page.offset + pageSize}">Older</a>` : ''}
  </nav>`
}

function conversationList(org: string, page: ConversationPage<ConversationSummary>): string {
  const scope = escape(org)
  return `<section class="panel">
    <form data-action="start-conversation"><button type="submit">Start conversation</button></form>
    ${page.items.length ? `<ul class="conversation-list">${page.items.slice(0, pageSize).map(item => `
      <li><a href="#conversation/${scope}/${escape(item.id)}">Conversation from
        <time datetime="${escape(item.created_at)}">${escape(new Date(item.created_at).toLocaleString())}</time>
      </a></li>`).join('')}</ul>` : '<p class="document-empty">No conversations on this page.</p>'}
    ${historyPagination('conversations/' + scope, page, 'Conversation pages')}
  </section>`
}

function conversationPage(org: string, history: ConversationHistory): string {
  const date = escape(new Date(history.created_at).toLocaleString())
  const scope = escape(org)
  return `<div class="document-toolbar">
      <p><a href="#conversations/${scope}">Back to conversations</a></p>
      <button type="button" data-reload class="quiet">Refresh history</button>
    </div>
    <p class="muted">Started ${date}</p>
    ${questionForm(true)}
    <section aria-labelledby="history-title">
      <h2 id="history-title">Saved questions</h2>
      ${history.items.length ? `<ol class="saved-turns">${history.items.slice(0, pageSize).map(turn => `
        <li class="saved-turn">
          <h3>${escape(turn.question)}</h3>
          <p class="hint"><time datetime="${escape(turn.created_at)}">${escape(new Date(turn.created_at).toLocaleString())}</time></p>
          ${turn.response ? questionResult(org, turn.response, turn.id) :
            '<section class="panel"><h4>Saved answer unavailable</h4><p>The original evidence is no longer accessible or has changed.</p></section>'}
        </li>`).join('')}</ol>` : '<p>No saved questions on this page.</p>'}
      ${historyPagination('conversation/' + scope + '/' + escape(history.id), history, 'Saved question pages')}
    </section>`
}
const evaluationStatuses = { queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed' }

function evaluationActive(run: EvaluationRun): boolean {
  return run.status === 'queued' || run.status === 'running'
}

function evaluationStatus(run: EvaluationRun): string {
  const color = run.status === 'completed' ? 'indexed' : run.status
  return `<span class="document-state" data-status="${color}">${evaluationStatuses[run.status]}</span>`
}

function evaluationList(org: string, runs: EvaluationRun[], offset: number): string {
  const path = 'evaluations/' + escape(org)
  const active = runs.find(evaluationActive)
  return `<p><a href="#evaluation-playground/${escape(org)}">Open RAG playground</a></p>
    <p><a href="#evaluation-dataset/${escape(org)}">Review benchmark dataset</a></p>
    <section class="panel">
      <h2>Start a benchmark</h2>
      <form data-action="start-evaluation">
        <fieldset class="evaluation-cutoffs"><legend>Retrieval cutoffs</legend>
          ${[1, 2, 3, 4].map(k => `<label class="checkbox"><input type="checkbox" name="cutoff" value="${k}"${k === 3 ? '' : ' checked'}>Top ${k}</label>`).join('')}
        </fieldset>
        ${active ? `<p><a href="#evaluation-run/${escape(org)}/${escape(active.id)}">Monitor active run</a></p>` :
          '<button type="submit">Start benchmark</button>'}
      </form>
    </section>
    <section class="panel">
      <div class="document-toolbar"><h2>Benchmark runs</h2><button type="button" data-reload class="quiet">Refresh runs</button></div>
      ${runs.length ? `<ul class="document-list">${runs.slice(0, pageSize).map(run => `
        <li class="document-row">
          <div><a href="#evaluation-run/${escape(org)}/${escape(run.id)}">Run from ${escape(new Date(run.created_at).toLocaleString())}</a>
            <p class="hint">${escape(run.dataset_version)}${run.failure_code ? ' · ' + escape(run.failure_code) : ''}</p></div>
          ${evaluationStatus(run)}
        </li>`).join('')}</ul>` : '<p>No benchmark runs on this page.</p>'}
      ${historyPagination(path, { items: runs, offset, limit: pageSize + 1 }, 'Benchmark pages')}
    </section>`
}

function playgroundPage(org: string, prompts: string[]): string {
  return `<p><a href="#evaluations/${escape(org)}">Back to evaluations</a></p>
    <section class="panel">
      <p>Gemini 3.5 Flash-Lite receives your question and the retrieved synthetic excerpts. Use synthetic test questions.</p>
      <form data-action="ask-playground" class="form-grid">
        <label>Question<textarea id="playground-question" name="question" rows="3" required maxlength="512"></textarea></label>
        <div><button type="submit">Send question</button></div>
      </form>
    </section>
    <details class="panel" open>
      <summary>Example questions</summary>
      <ol class="playground-prompts">${prompts.map(prompt => `<li>
        <span>${escape(prompt)}</span>
        <button type="button" class="quiet" data-copy-playground="${escape(prompt)}" aria-label="Copy question: ${escape(prompt)}">Copy</button>
      </li>`).join('')}</ol>
    </details>
    <div id="playground-result"></div>`
}

function playgroundResult(result: PlaygroundResult): string {
  const { chunks, response } = result
  return `<section class="panel" aria-labelledby="playground-chunks-heading">
    <h2 id="playground-chunks-heading">Retrieved chunks (${chunks.length})</h2>
    ${chunks.length ? `<ol class="playground-chunks">${chunks.map(chunk => `<li value="${chunk.rank}">
      <strong>Rank ${chunk.rank}</strong> · ${escape(chunk.filename ?? 'Synthetic source')} ·
      Page ${chunk.page_number ?? chunk.source_position} · Chunk ${chunk.chunk_position} ·
      Characters ${chunk.source_start}–${chunk.source_end}
      <p class="search-passage">${escape(chunk.passage)}</p>
    </li>`).join('')}</ol>` : '<p>No chunks were retrieved.</p>'}
  </section>
  <section class="panel" aria-labelledby="playground-answer-heading">
    <h2 id="playground-answer-heading">Gemini answer</h2>
    ${response.status === 'insufficient_evidence' ? '<p><strong>Insufficient evidence</strong></p>' : ''}
    <p class="answer-text">${escape(response.answer)}</p>
    ${response.citations.length ? `<h3>Sources</h3><ul class="answer-source">${response.citations.map(source => `<li>
      <strong>${escape(source.filename ?? 'Synthetic source')}</strong> · Page ${source.page_number ?? source.source_position}
      <blockquote>${escape(source.quote)}</blockquote>
    </li>`).join('')}</ul>` : ''}
  </section>`
}

function evaluationDataset(org: string, dataset: EvaluationDataset): string {
  const sample = new Set(dataset.human_review.sample)
  return `<p><a href="#evaluations/${escape(org)}">Back to evaluations</a></p>
    <section class="panel"><h2>${escape(dataset.version)}</h2>
      <p>${dataset.documents.length} synthetic documents · ${dataset.questions.length} labeled questions</p>
      <dl class="details"><div><dt>Fingerprint</dt><dd>${escape(dataset.digest)}</dd></div>
        <div><dt>Human review</dt><dd>${escape(dataset.human_review.status)}</dd></div></dl>
      <h3>Review sample</h3>
      <ul class="document-list">${dataset.questions.filter(question => sample.has(question.id)).map(question => `
        <li class="document-row"><div>${escape(question.question)}
          <p class="hint">${escape(question.category)} · Expected: ${question.expected === 'answer' ? 'Answer' : 'Abstain'}</p></div></li>
      `).join('')}</ul>
    </section>`
}

function evaluationProgress(run: EvaluationDetail): string {
  const counted = Object.values(run.summaries).reduce((total, strategy) => ({
    completed: total.completed + strategy.completed,
    failed: total.failed + strategy.failed,
    pending: total.pending + strategy.pending,
  }), { completed: 0, failed: 0, pending: 0 })
  const total = counted.completed + counted.failed + counted.pending
  return `<div class="document-toolbar"><h2>${evaluationStatus(run)}</h2>
      <p>${counted.completed + counted.failed} of ${total} cases processed</p></div>
    ${total ? `<progress class="evaluation-progress" aria-label="Cases processed" value="${counted.completed + counted.failed}" max="${total}"></progress>` : ''}
    <p class="hint">${counted.completed} completed · ${counted.failed} failed · ${counted.pending} pending</p>
    ${run.failure_code ? `<p class="error">Run failure: ${escape(run.failure_code)}</p>` : ''}`
}

function compareEvaluations(run: EvaluationDetail): string {
  const strategies = Object.entries(run.configuration.strategies)
  const row = (name: string, values: (number | null | undefined)[], format: (value: number) => string) =>
    `<tr><th scope="row">${escape(name)}</th>${values.map(value =>
      `<td>${value == null ? '—' : escape(format(value))}</td>`).join('')}</tr>`
  const percent = (value: number) => new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(value)
  const metric = (value: number) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)
  const money = (value: number) => new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(value)
  const scores: [string, keyof EvaluationDetail['summaries'][string], (value: number) => string][] = [
    ['Cases completed', 'completed', metric], ['Cases failed', 'failed', metric], ['Cases pending', 'pending', metric],
    ['Answer correctness', 'correct', percent], ['Completeness', 'completeness', percent],
    ['Faithfulness', 'faithful', percent], ['Citation validity', 'citation_validity', percent],
    ['Correct abstention', 'abstention_correct', percent], ['Authorization checks passed', 'authorization_ok', percent],
    ['Median latency (ms)', 'p50_latency_ms', metric], ['95th percentile latency (ms)', 'p95_latency_ms', metric],
    ['Mean runner CPU time (ms)', 'runner_cpu_ms', metric], ['Mean input tokens', 'input_tokens', metric],
    ['Mean output tokens', 'output_tokens', metric], ['Mean provider cost per query', 'provider_cost_usd', money],
  ]
  return `<h2>Strategy comparison</h2>
    <p class="hint">Metrics summarize completed cases. A dash means the metric is unavailable.</p>
    <div class="table-scroll"><table class="evaluation-table">
      <thead><tr><th scope="col">Metric</th>${strategies.map(([key, info]) =>
        `<th scope="col">${escape(key)}<br><span class="hint">${info.chunk_size} tokens · ${info.overlap} overlap</span></th>`).join('')}</tr></thead>
      <tbody>
      ${run.configuration.cutoffs.map(k => (
        row('Precision at ' + k, strategies.map(([key]) => run.summaries[key]?.retrieval[String(k)]?.precision), percent) +
        row('Recall at ' + k, strategies.map(([key]) => run.summaries[key]?.retrieval[String(k)]?.recall), percent)
      )).join('')}
      ${scores.map(([name, key, format]) => row(name, strategies.map(([strategy]) => {
        const value = run.summaries[strategy]?.[key]
        return typeof value === 'number' ? value : null
      }), format)).join('')}
      </tbody></table></div>
    <p class="hint">${escape(run.configuration.cost_method)}</p>`
}

function evaluationCases(run: EvaluationDetail): string {
  return `<summary>Case results (${run.cases.length})</summary>
    <div class="table-scroll"><table class="evaluation-table">
      <thead><tr><th scope="col">Strategy</th><th scope="col">Question</th><th scope="col">Status</th>
        <th scope="col">Correct</th><th scope="col">Latency (ms)</th><th scope="col">Failure code</th></tr></thead>
      <tbody>${run.cases.map(item => `<tr><td>${escape(item.strategy)}</td>
        <th scope="row">${escape(item.question_id)}</th><td>${escape(item.status)}</td>
        <td>${item.result?.correct === undefined ? '—' : item.result.correct ? 'Yes' : 'No'}</td>
        <td>${item.result?.latency_ms == null ? '—' : Math.round(item.result.latency_ms)}</td>
        <td>${escape(item.result?.failure_code ?? '—')}</td></tr>`).join('')}</tbody>
    </table></div>`
}

function evaluationRunPage(org: string, run: EvaluationDetail): string {
  return `<div class="document-toolbar">
    <p><a href="#evaluations/${escape(org)}">Back to evaluations</a></p>
    <button type="button" data-reload class="quiet">Refresh run</button>
    </div>
    <section class="panel" id="evaluation-progress">${evaluationProgress(run)}</section>
    <section class="panel" id="evaluation-comparison">${compareEvaluations(run)}</section>
    <details class="panel" id="evaluation-cases">${evaluationCases(run)}</details>
    <details class="panel" id="evaluation-configuration"><summary>Run configuration</summary>
      <p>Dataset ${escape(run.dataset_version)} · Configuration ${escape(run.config_version)}</p>
      <pre>${escape(JSON.stringify(run.configuration, null, 2))}</pre>
    </details>`
}

function followEvaluation(id: number, org: string, runId: string): void {
  statusTimer = window.setTimeout(async () => {
    if (id !== renderId) return
    if (busy || document.hidden) {
      followEvaluation(id, org, runId)
      return
    }
    try {
      const run = await getEvaluationRun(org, runId)
      if (id !== renderId) return
      const elements = [
        ['#evaluation-progress', evaluationProgress(run)],
        ['#evaluation-comparison', compareEvaluations(run)],
        ['#evaluation-cases', evaluationCases(run)],
      ] as const
      for (const [selector, html] of elements) {
        const element = root.querySelector(selector)
        if (element) element.innerHTML = html
      }
      const configuration = root.querySelector('#evaluation-configuration pre')
      if (configuration) configuration.textContent = JSON.stringify(run.configuration, null, 2)
      if (evaluationActive(run)) followEvaluation(id, org, runId)
    } catch (error) {
      if (id !== renderId) return
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) void render()
      else showError(error)
    }
  }, 10000)
}
const documentPages: Record<string, string> = {
  documents: 'Documents', 'document-upload': 'Upload document', search: 'Search documents', questions: 'Ask a question',
  conversations: 'Conversations', conversation: 'Conversation',
  evaluations: 'Evaluations', 'evaluation-dataset': 'Benchmark dataset', 'evaluation-run': 'Benchmark run',
  'evaluation-playground': 'RAG playground',
  document: 'Document details', 'document-access': 'Document access',
  'document-delete': 'Confirm deletion', processing: 'Processing jobs', 'processing-job': 'Processing job',
}
let restoring = true

async function render(): Promise<void> {
  window.clearTimeout(statusTimer)
  const id = ++renderId
  const { page, org, documentId, offset, params } = route()
  const profile = currentProfile()
  if (restoring) {
    frame('Restoring session', '<p>Connecting to EDI…</p>')
    return
  }
  if (switchingOrganization) {
    frame('Switching organization', '<p>Opening the selected organization…</p>')
    return
  }
  if (page === 'invitation' || page === 'accept-invitation') {
    await renderInvitation(id)
    return
  }
  if (!profile) {
    frame('Sign in', signInPage())
    return
  }
  if (page === 'account' || !page || page === 'sign-in' || page === 'accept-invitation') {
    frame('Your account', accountPage(profile), profile)
    return
  }

  const documentPage = Object.hasOwn(documentPages, page)
  const membership = profile.memberships.find(item => item.organization_id === org)
  const isDocumentAdmin = membership?.role === 'org_admin'
  let title = documentPage ? documentPages[page]
    : page === 'organizations' ? 'Organizations' : page === 'members' ? 'Members' : 'Invitations'
  const detailRoute = ['document', 'document-access', 'document-delete', 'processing-job', 'conversation', 'evaluation-run'].includes(page)
  const evaluationPage = ['evaluations', 'evaluation-dataset', 'evaluation-run', 'evaluation-playground'].includes(page)
  const adminDocumentPage = ['document-access', 'processing', 'processing-job'].includes(page)
  const validEvaluationRoute = evaluationPage && profile.is_super_admin && uuid.test(org) &&
    (!detailRoute || uuid.test(documentId))
  const validDocumentRoute = documentPage && !evaluationPage && uuid.test(org) && membership &&
    (!detailRoute || uuid.test(documentId)) && (!adminDocumentPage || isDocumentAdmin)
  const validOrgRoute = (page === 'members' || page === 'invitations') && uuid.test(org) && canManage(profile, org)
  if (!(page === 'organizations' ? profile.is_super_admin : validEvaluationRoute || validDocumentRoute || validOrgRoute)) {
    frame('Access unavailable', '<p>This page is unavailable for your account.</p><a href="#account">Return to account</a>', profile)
    return
  }
  if ((validEvaluationRoute || validDocumentRoute) && org !== profile.active_organization_id) {
    const context = validEvaluationRoute ? 'Select this organization to view its benchmark runs.' :
      `Open this page in <strong>${escape(membership?.organization_name ?? '')}</strong>
      as ${escape(roleName(membership?.role ?? null).toLowerCase())}.`
    frame('Switch organization', `<p>${context}</p>
      <form data-action="switch-document-org" class="inline-form">
        <button type="submit">Switch and continue</button><a href="#account">Cancel</a>
      </form>`, profile)
    return
  }
  const pendingNotice = notice
  notice = ''
  frame(title, '<p>Loading…</p>', profile)
  const query = '?limit=' + pageSize + '&offset=' + offset
  try {
    let content: string
    if (validEvaluationRoute) {
      const organization = await api<Organization>(organizationPath(org))
      if (page === 'evaluations') {
        content = evaluationList(org, await listEvaluationRuns(org, offset, pageSize + 1), offset)
      } else if (page === 'evaluation-playground') {
        content = playgroundPage(org, await getPlaygroundPrompts(org))
      } else if (page === 'evaluation-dataset') {
        content = evaluationDataset(org, await getEvaluationDataset(org))
      } else {
        const run = await getEvaluationRun(org, documentId)
        content = evaluationRunPage(org, run)
        if (id === renderId && evaluationActive(run)) followEvaluation(id, org, documentId)
      }
      content = `<p class="workspace-label">Organization: <strong>${escape(organization.name)}</strong></p>` + content
    } else if (validDocumentRoute && membership) {
      const path = organizationPath(org) + '/documents'
      if (page === 'documents') {
        const value = params.get('status')
        const filter = documentStatus(value) ? value : ''
        const result = await api<Page<DocumentRecord>>(path + query + (filter ? '&status=' + filter : ''))
        content = documentLibrary(org, membership.organization_name, result, filter, isDocumentAdmin)
      } else if (page === 'search') {
        content = searchPage()
      } else if (page === 'questions') {
        content = questionPage()
      } else if (page === 'conversations') {
        content = conversationList(org, await listConversations(org, offset, pageSize + 1))
      } else if (page === 'conversation') {
        content = conversationPage(org, await getConversation(org, documentId, offset, pageSize + 1))
      } else if (page === 'document-upload') {
        content = documentUpload(org, membership.organization_name)
      } else if (page === 'processing') {
        const value = params.get('status')
        const filter = isJobStatus(value) ? value : ''
        const jobs = await api<Page<ProcessingJob>>(processingPath(org) + query + (filter ? '&status=' + filter : ''))
        content = processingList(org, membership.organization_name, jobs, filter)
      } else if (page === 'processing-job') {
        const jobPath = processingPath(org) + '/' + encodeURIComponent(documentId)
        const job = await api<ProcessingJob>(jobPath)
        const source = await api<DocumentRecord>(path + '/' + encodeURIComponent(job.document_id))
        content = processingDetails(org, job, source)
        if ((job.status === 'queued' || job.status === 'processing') && id === renderId) {
          followStatus(id, job.status, async () => (await api<ProcessingJob>(jobPath)).status)
        }
      } else {
        const target = path + '/' + encodeURIComponent(documentId)
        const document = await api<DocumentRecord>(target)
        if (page === 'document-delete' && document.status !== 'deleted') {
          content = isDocumentAdmin || document.uploader_id === profile.id
            ? confirmDocumentDeletion(org, document)
            : '<p>Only the uploader or an organization admin can delete this document.</p>'
        } else if (page === 'document-access' && document.status !== 'deleted') {
          const memberOffset = pageOffset(params.get('members'))
          const [grants, members] = await Promise.all([
            api<DocumentGrants>(target + '/permissions' + query),
            api<Page<Member>>(organizationPath(org) + '/users?limit=' + pageSize + '&offset=' + memberOffset),
          ])
          content = documentAccess(org, document, grants, members)
        } else {
          if (page === 'document-delete') title = 'Document details'
          content = documentDetails(org, document, profile, isDocumentAdmin)
          if (page === 'document' && pendingDocument(document.status) && id === renderId) {
            followStatus(id, document.status, async () => (await api<DocumentRecord>(target)).status)
          }
        }
      }
    } else if (page === 'organizations') {
      content = organizationsPage(await api<Page<Organization>>('/organizations' + query), profile)
    } else {
      const path = organizationPath(org)
      const membership = profile.memberships.find(item => item.organization_id === org)
      const name = membership?.organization_name ?? (await api<Organization>(path)).name
      content = page === 'members'
        ? membersPage(org, name, await api<Page<Member>>(path + '/users' + query), profile.is_super_admin)
        : invitationsPage(org, name, await api<Page<Invitation>>(path + '/users/invitations' + query))
    }
    if (id === renderId) {
      notice = pendingNotice
      frame(title, content, currentProfile())
    }
  } catch (error) {
    if (id !== renderId) return
    if (!currentProfile()) {
      notice = 'Your session has ended. Sign in again.'
      go('sign-in')
      return
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      void render()
      return
    }
    if (page.startsWith('evaluation') && error instanceof ApiError && (error.status === 403 || error.status === 404)) {
      frame('Access unavailable', `<p>This evaluation is unavailable in the selected organization.</p>
        <a href="#evaluations/${escape(org)}">Back to evaluations</a>`, currentProfile())
      return
    }
    if ((page === 'conversation' || page === 'conversations') &&
        error instanceof ApiError && (error.status === 403 || error.status === 404)) {
      frame('Access unavailable', `<p>This conversation page is unavailable in the selected organization.</p>
        <a href="#conversations/${escape(org)}">Back to conversations</a>`, currentProfile())
      return
    }
    if (documentPage && error instanceof ApiError && (error.status === 403 || error.status === 404)) {
      frame('Access unavailable', `<p>This document page is unavailable in the selected organization.</p>
        <a href="#documents/${escape(org)}">Back to documents</a>`, currentProfile())
      return
    }
    notice = pendingNotice
    frame(title, '<button type="button" data-reload>Try again</button>', currentProfile())
    showError(error)
  }
}

async function submit(form: HTMLFormElement): Promise<void> {
  if (busy || restoring || renderedHash !== location.hash) return
  const action = form.dataset.action
  const id = form.dataset.id ?? ''
  const { org, documentId } = route()
  const data = new FormData(form)
  const field = (name: string) => String(data.get(name) ?? '')
  const path = organizationPath(org)
  const documents = path + '/documents'
  const document = documents + '/' + encodeURIComponent(documentId)
  const users = path + '/users'
  const invites = users + '/invitations'
  const renderAtStart = renderId
  const destructive: Record<string, string> = {
    'deactivate-member': 'Deactivate this membership and revoke its active sessions?',
    revoke: 'Revoke this invitation?',
    'reprocess-job': 'Reprocess this document? Its current search index will be cleared while the job runs.',
    'revoke-document': 'Revoke document access for ' + (form.dataset.member ?? 'this member') + '?',
  }
  const confirmation = destructive[action ?? ''] ??
    (action === 'update-org' && field('active') === 'false' ? 'Save this organization as inactive and revoke organization sessions?' :
      action === 'update-member' && field('active') === 'false' ? 'Save this membership as inactive and revoke organization sessions?' : '')
  if (confirmation && !window.confirm(confirmation)) return
  busy = true
  root.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = true })
  root.querySelector('#error')?.setAttribute('hidden', '')
  let next = ''
  try {
    switch (action) {
      case 'ask-playground': {
        const output = root.querySelector('#playground-result')
        const question = field('question').trim()
        if (!output || !question) throw new Error('Enter a question.')
        output.replaceChildren()
        const status = root.querySelector('#status')
        if (status) status.textContent = 'Retrieving chunks and generating an answer…'
        const result = await askPlayground(org, question)
        if (renderAtStart === renderId && renderedHash === location.hash) {
          output.innerHTML = playgroundResult(result)
          if (status) status.textContent = 'Playground results ready.'
        }
        return
      }
      case 'start-evaluation': {
        const cutoffs = data.getAll('cutoff').map(Number)
        if (!cutoffs.length) throw new Error('Select at least one retrieval cutoff.')
        const run = await startEvaluationRun(org, cutoffs)
        if (renderAtStart === renderId && renderedHash === location.hash) {
          next = 'evaluation-run/' + org + '/' + run.id
        }
        break
      }
      case 'start-conversation': {
        const conversation = await startConversation(org)
        if (renderAtStart === renderId && renderedHash === location.hash) {
          next = 'conversation/' + org + '/' + conversation.id
        }
        break
      }
      case 'save-conversation-question': {
        const question = field('question').trim()
        if (!question || Array.from(question).length > 512) {
          throw new Error('Enter a question between 1 and 512 characters.')
        }
        const fields = form.querySelector('fieldset')
        const status = root.querySelector('#status')
        if (fields) fields.disabled = true
        if (status) status.textContent = 'Finding supporting evidence…'
        try {
          await saveConversationQuestion(org, documentId, question)
          if (renderAtStart === renderId && renderedHash === location.hash) {
            notice = 'Question saved.'
            next = 'conversation/' + org + '/' + documentId
          }
        } finally {
          if (fields) fields.disabled = false
        }
        break
      }
      case 'ask-document-question': {
        const question = field('question').trim()
        const result = root.querySelector('#question-result')
        const status = root.querySelector('#status')
        const fields = form.querySelector('fieldset')
        result?.replaceChildren()
        if (!question || Array.from(question).length > 512) {
          throw new Error('Enter a question between 1 and 512 characters.')
        }
        if (status) status.textContent = 'Finding supporting evidence…'
        if (fields) fields.disabled = true
        try {
          const response = await askDocumentQuestion(org, question)
          if (renderAtStart === renderId && renderedHash === location.hash) {
            if (status) status.textContent = ''
            if (result) result.innerHTML = questionResult(org, response)
          }
        } finally {
          if (fields) fields.disabled = false
        }
        return
      }
      case 'search-documents': {
        const query = field('query').trim()
        const mode = field('mode')
        const results = root.querySelector('#search-results')
        const status = root.querySelector('#status')
        const fields = form.querySelector('fieldset')
        if (results) results.replaceChildren()
        if (!query || Array.from(query).length > 1024) {
          throw new Error('Enter a search query between 1 and 1,024 characters.')
        }
        if (!isSearchMode(mode)) throw new Error('Choose a search mode.')
        if (status) status.textContent = 'Searching…'
        if (fields) fields.disabled = true
        try {
          const response = await searchDocuments(org, query, mode)
          if (renderAtStart === renderId && renderedHash === location.hash) {
            if (status) status.textContent = ''
            if (results) results.innerHTML = searchResults(org, response.items)
          }
        } finally {
          if (fields) fields.disabled = false
        }
        return
      }
      case 'filter-jobs': {
        const status = field('status')
        next = 'processing/' + org + (isJobStatus(status) ? '?status=' + status : '')
        break
      }
      case 'queue-document': {
        const job = await api<{ id: string }>(processingPath(org), 'POST', { document_id: documentId })
        notice = 'Processing job created. Its current status is shown below.'
        next = 'processing-job/' + org + '/' + job.id
        break
      }
      case 'retry-job':
      case 'reprocess-job': {
        const job = processingPath(org) + '/' + encodeURIComponent(documentId)
        await api(job + (action === 'retry-job' ? '/retry' : '/reprocess'), 'POST')
        notice = action === 'retry-job' ? 'Retry queued.' : 'Reprocessing queued.'
        break
      }
      case 'filter-documents': {
        const status = field('status')
        next = 'documents/' + org + (documentStatus(status) ? '?status=' + status : '')
        break
      }
      case 'upload-document': {
        const file = uploadFile(data.get('file'))
        const announcement = root.querySelector('#status')
        if (announcement) announcement.textContent = 'Uploading original…'
        const result = await api<{ id: string }>(documents + '?filename=' + encodeURIComponent(file.name), 'POST', file.body)
        notice = 'Original uploaded. Processing status is shown below.'
        next = 'document/' + org + '/' + result.id
        break
      }
      case 'download-document': {
        const original = await api<Blob>(document + '/download', 'GET', undefined, 'blob')
        if (renderAtStart === renderId) saveOriginal(original, form.dataset.filename ?? 'original')
        return
      }
      case 'delete-document':
      case 'cleanup-document':
        await api(document, 'DELETE')
        notice = action === 'delete-document' ? 'Document deleted.' : 'Original file removal confirmed.'
        next = 'documents/' + org
        break
      case 'grant-document':
      case 'revoke-document': {
        const member = action === 'grant-document' ? field('member') : id
        if (!uuid.test(member)) throw new Error('Select an organization member.')
        await api(document + '/permissions/' + encodeURIComponent(member), action === 'grant-document' ? 'PUT' : 'DELETE')
        notice = action === 'grant-document' ? 'Read access granted.' : 'Read access revoked.'
        break
      }
      case 'login':
        await signIn(field('email').trim(), field('password'))
        next = 'account'
        break
      case 'logout':
        await signOut()
        notice = 'You signed out.'
        next = 'sign-in'
        break
      case 'switch':
      case 'switch-document-org': {
        const from = location.hash
        const target = action === 'switch-document-org' ? org : id || field('org')
        const reloadPage = action === 'switch-document-org' ? from.slice(1) : 'account'
        switchingOrganization = true
        window.clearTimeout(statusTimer)
        frame('Switching organization', '<p>Opening the selected organization…</p>')
        try {
          await switchOrganization(target)
        } catch (error) {
          switchingOrganization = false
          await render()
          showError(error)
          return
        } finally {
          switchingOrganization = false
        }
        notice = 'Active organization updated.'
        next = location.hash === from ? reloadPage : 'account'
        break
      }
      case 'invitation-terms':
        if (invitationLink?.action !== 'accept' || !invitationPreview ||
            invitationStep !== 'confirm' || !data.has('terms')) return
        invitationStep = 'password'
        break
      case 'accept': {
        const link = invitationLink
        if (link?.action !== 'accept' || !invitationPreview || invitationStep !== 'password') return
        if (!invitationPreview.existing_account && field('password') !== field('confirmation')) {
          throw new Error('The passwords do not match.')
        }
        await acceptInvitation(link.org, {
          token: link.token, password: field('password'), full_name: field('name').trim() || undefined,
          terms_accepted: true,
        })
        if (invitationLink === link) {
          invitationLink = undefined
          invitationPreview = undefined
          invitationStep = 'accepted'
        }
        break
      }
      case 'reject-invitation': {
        const link = invitationLink
        if (link?.action !== 'reject' || !invitationPreview) return
        await rejectInvitation(link.org, link.token)
        if (invitationLink === link) {
          invitationLink = undefined
          invitationPreview = undefined
          invitationStep = 'rejected'
        }
        break
      }
      case 'add-member':
        await api(users, 'POST', {
          email: field('email').trim(), full_name: field('name').trim(),
          role: field('role'), password: field('password') || undefined,
        })
        notice = 'Member added.'
        break
      case 'update-member':
        await api(users + '/' + encodeURIComponent(id), 'PATCH', {
          full_name: field('name').trim(), role: field('role'), is_active: field('active') === 'true',
        })
        notice = 'Member updated.'
        break
      case 'deactivate-member':
        await api(users + '/' + encodeURIComponent(id) + '/deactivate', 'POST')
        notice = 'Membership deactivated.'
        break
      case 'invite':
        await api(invites, 'POST', { email: field('email').trim(), role: field('role') })
        notice = 'Invitation email sent.'
        break
      case 'revoke':
        await api(invites + '/' + encodeURIComponent(id), 'DELETE')
        notice = 'Invitation revoked.'
        break
      case 'create-org': {
        const email = field('adminEmail').trim()
        const full_name = field('adminName').trim()
        const password = field('adminPassword')
        if ((email || full_name || password) && !(email && full_name && password)) {
          throw new Error('Fill in all three initial administrator fields, or leave them blank.')
        }
        await api('/organizations', 'POST', {
          name: field('name').trim(), slug: field('slug').trim(),
          initial_admin: email ? { email, full_name, password } : undefined,
        })
        notice = 'Organization created.'
        break
      }
      case 'update-org':
        await api('/organizations/' + encodeURIComponent(id), 'PATCH', {
          name: field('name').trim(), slug: field('slug').trim(), is_active: field('active') === 'true',
        })
        notice = 'Organization updated.'
        break
    }
    busy = false
    if (next) go(next)
    else {
      if (renderAtStart !== renderId) { notice = '' }
      await render()
    }
  } catch (error) {
    if (renderAtStart === renderId) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        await render()
      } else if (error instanceof ApiError && error.status === 401 && !currentProfile() &&
          action !== 'login' && action !== 'accept') {
        notice = 'Your session has ended. Sign in again.'
        go('sign-in')
      } else {
        if (error instanceof ApiError && (
          (action === 'delete-document' && error.code === 'DOCUMENT_STORAGE_UNAVAILABLE') ||
          (action === 'save-conversation-question' && [403, 404].includes(error.status)) ||
          ((action === 'retry-job' || action === 'reprocess-job') && [409, 503].includes(error.status))
        )) {
          busy = false
          await render()
        }
        const announcement = root.querySelector('#status')
        if (announcement) announcement.textContent = ''
        showError(error)
      }
    }
  } finally {
    busy = false
    root.querySelector('main')?.setAttribute('aria-busy', 'false')
    root.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = false })
  }
}

root.addEventListener('submit', event => {
  if (!(event.target instanceof HTMLFormElement)) return
  event.preventDefault()
  void submit(event.target)
})
root.addEventListener('click', event => {
  if (!(event.target instanceof HTMLElement)) return
  if (event.target.closest('[data-reload]')) void render()
  const prompt = event.target.closest<HTMLElement>('[data-copy-playground]')?.dataset.copyPlayground
  if (!prompt) return
  const question = root.querySelector<HTMLTextAreaElement>('#playground-question')
  question?.focus()
  if (!navigator.clipboard) {
    if (question) question.value = prompt
    return
  }
  void navigator.clipboard.writeText(prompt).then(() => {
    const status = root.querySelector('#status')
    if (status && question?.isConnected) status.textContent = 'Question copied. Paste it into the Question field.'
  }).catch(() => {
    if (question?.isConnected) question.value = prompt
  })
})
function recheckDocumentPage(): void {
  if (!busy && !document.hidden && currentProfile() && Object.hasOwn(documentPages, route().page)) {
    void render()
  }
}

document.addEventListener('visibilitychange', recheckDocumentPage)
window.addEventListener('pageshow', event => { if (event.persisted) recheckDocumentPage() })
window.addEventListener('hashchange', () => {
  readInvitationLink()
  void render()
})

readInvitationLink()
void (async () => {
  await render()
  let failure: unknown
  try {
    await refresh()
    await loadProfile()
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) failure = error
  } finally {
    restoring = false
    await render()
    if (failure) showError(failure)
  }
})()
