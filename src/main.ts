import './style.css'
import {
  acceptInvitation, api, ApiError, currentProfile, loadProfile, refresh,
  signIn, signOut, switchOrganization,
} from './api'
import type { Invitation, Member, Organization, Page, Profile, Role } from './api'

const root = document.querySelector<HTMLElement>('#app')!
const pageSize = 20
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
let renderId = 0
let busy = false
let notice = ''
let invitation: (Invitation & { token: string; organization_id: string }) | undefined

function escape(value: string | number): string {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]!)
}

function route(): { page: string; org: string; offset: number } {
  const [path, query] = location.hash.slice(1).split('?')
  const [page = '', org = ''] = path.split('/')
  const offset = Number(new URLSearchParams(query).get('offset'))
  return { page, org, offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0 }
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
  document.title = title + ' | EDI'
  const adminOrg = profile?.active_organization_id
  root.innerHTML = `
    <header class="top">
      <a class="brand" href="#${profile ? 'account' : 'sign-in'}" aria-label="EDI home">
        <span class="mark" aria-hidden="true"><i></i><i></i><i></i></span><span>EDI</span>
      </a>
      ${profile ? `<nav aria-label="Account navigation">
        ${nav('account', 'Account')}
        ${adminOrg && canManage(profile, adminOrg) ? nav('members/' + escape(adminOrg), 'Members') : ''}
        ${profile.is_super_admin ? nav('organizations', 'Organizations') : ''}
      </nav><form data-action="logout" class="logout"><button class="quiet" type="submit">Sign out</button></form>`
      : `<nav aria-label="Account access">${nav('sign-in', 'Sign in')}${nav('accept-invitation', 'Accept invitation')}</nav>`}
    </header>
    <main id="main" class="${profile ? 'workspace' : 'access'}" aria-busy="${busy}">
      <section class="${profile ? 'workspace-content' : 'access-card'}">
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

function invitationPage(): string {
  return `<form data-action="accept" class="form-stack">
    <label>Organization ID<input name="org" required pattern="[0-9a-fA-F\\-]{36}" spellcheck="false" autocomplete="off"></label>
    <label>Invitation token<input name="token" type="password" minlength="64" maxlength="64" autocomplete="off" required></label>
    <label>Full name for a new account<input name="name" autocomplete="name" maxlength="200"></label>
    <label>Password<input name="password" type="password" maxlength="256" aria-describedby="password-help" required></label>
    <p class="hint" id="password-help">Use your current password if you already have an account. New accounts require at least 10 characters.</p>
    <button type="submit">Accept invitation</button>
  </form>`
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
  if (total <= limit && offset === 0) return ''
  return `<nav class="pagination" aria-label="Result pages">
    ${offset > 0 ? `<a href="#${path}?offset=${Math.max(offset - limit, 0)}">Previous</a>` : ''}
    <span>${result.items.length ? offset + 1 : 0}–${result.items.length ? offset + result.items.length : 0} of ${total}</span>
    ${offset + limit < total ? `<a href="#${path}?offset=${offset + limit}">Next</a>` : ''}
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
  const created = invitation?.organization_id === org ? invitation : undefined
  return orgNav(org, name) + `
    ${created ? `<section class="panel token"><h2>Invitation details</h2>
      <p>Share the organization ID and token privately with ${escape(created.email)}. The token is displayed only here.</p>
      <label>Organization ID<input readonly value="${escape(org)}"></label>
      <label>Invitation token<input readonly value="${escape(created.token)}" autocomplete="off" spellcheck="false"></label>
      <form data-action="dismiss-token"><button type="submit" class="quiet">Hide token</button></form>
    </section>` : ''}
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
        <form data-action="switch" data-id="${escape(org.id)}"><button type="submit" class="quiet">Switch to organization</button></form></div>` : ''}
    </details>`).join('') || '<p>No organizations found.</p>'}
    ${paginate('organizations', result)}
  </section>`
}

let restoring = true

async function render(): Promise<void> {
  const id = ++renderId
  const { page, org, offset } = route()
  const profile = currentProfile()
  if (restoring) {
    frame('Restoring session', '<p>Connecting to EDI…</p>')
    return
  }
  if (!profile) {
    invitation = undefined
    if (page === 'accept-invitation') frame('Accept invitation', invitationPage())
    else frame('Sign in', signInPage())
    return
  }
  if (page === 'account' || !page || page === 'sign-in' || page === 'accept-invitation') {
    frame('Your account', accountPage(profile), profile)
    return
  }

  const title = page === 'organizations' ? 'Organizations' : page === 'members' ? 'Members' : 'Invitations'
  const validOrgRoute = (page === 'members' || page === 'invitations') && uuid.test(org) && canManage(profile, org)
  if (!(page === 'organizations' ? profile.is_super_admin : validOrgRoute)) {
    frame('Access unavailable', '<p>This page is unavailable for your account.</p><a href="#account">Return to account</a>', profile)
    return
  }
  const pendingNotice = notice
  notice = ''
  frame(title, '<p>Loading…</p>', profile)
  const query = '?limit=' + pageSize + '&offset=' + offset
  try {
    let content: string
    if (page === 'organizations') {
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
    frame(title, '<button type="button" data-reload>Try again</button>', currentProfile())
    showError(error)
  }
}

async function submit(form: HTMLFormElement): Promise<void> {
  if (busy || restoring) return
  const action = form.dataset.action
  const id = form.dataset.id ?? ''
  const { org } = route()
  const data = new FormData(form)
  const field = (name: string) => String(data.get(name) ?? '')
  const path = organizationPath(org)
  const users = path + '/users'
  const invites = users + '/invitations'
  const renderAtStart = renderId
  const destructive: Record<string, string> = {
    'deactivate-member': 'Deactivate this membership and revoke its active sessions?',
    revoke: 'Revoke this invitation?',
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
      case 'login':
        await signIn(field('email').trim(), field('password'))
        next = 'account'
        break
      case 'logout':
        await signOut()
        invitation = undefined
        notice = 'You signed out.'
        next = 'sign-in'
        break
      case 'switch':
        await switchOrganization(id || field('org'))
        invitation = undefined
        notice = 'Active organization updated.'
        next = 'account'
        break
      case 'accept': {
        const target = field('org').trim()
        if (!uuid.test(target)) throw new Error('Enter the organization ID from your invitation.')
        await acceptInvitation(target, {
          token: field('token'), password: field('password'), full_name: field('name').trim() || undefined,
        })
        notice = 'Invitation accepted. Sign in to access your organization.'
        next = 'sign-in'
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
        invitation = await api<typeof invitation>(invites, 'POST', {
          email: field('email').trim(), role: field('role'),
        })
        notice = 'Invitation created.'
        break
      case 'dismiss-token':
        invitation = undefined
        break
      case 'revoke':
        await api(invites + '/' + encodeURIComponent(id), 'DELETE')
        if (invitation?.id === id) invitation = undefined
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
      if (renderAtStart !== renderId) { invitation = undefined; notice = '' }
      await render()
    }
  } catch (error) {
    if (renderAtStart === renderId) {
      if (error instanceof ApiError && error.status === 401 && !currentProfile() &&
          action !== 'login' && action !== 'accept') {
        notice = 'Your session has ended. Sign in again.'
        go('sign-in')
      } else {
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
  if (event.target instanceof HTMLElement && event.target.closest('[data-reload]')) void render()
})
window.addEventListener('hashchange', () => {
  invitation = undefined
  void render()
})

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
