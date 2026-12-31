import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const frontend = process.env.EDI_SMOKE_URL ?? 'http://127.0.0.1:5173'
const inbox = process.env.EDI_SMOKE_INBOX_URL ?? 'http://127.0.0.1:8025'
const admin = process.env.EDI_SMOKE_ADMIN_EMAIL
const adminPassword = process.env.EDI_SMOKE_ADMIN_PASSWORD
assert(admin && adminPassword, 'Set credentials for a synthetic platform admin on an isolated backend.')
const chrome = process.env.EDI_SMOKE_CHROME ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find(existsSync)
assert(chrome, 'Set EDI_SMOKE_CHROME to a Chromium browser executable.')

const profile = await mkdtemp(join(tmpdir(), 'edi-auth-smoke-'))
const browser = spawn(chrome, [
  '--headless', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' })
let socket

async function until(check, label, attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error('Timed out: ' + label)
}

try {
  const portFile = await until(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''), 'Chromium startup')
  const [port] = portFile.split('\n')
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true })
    if (message.id) {
      pending.get(message.id)?.(message)
      pending.delete(message.id)
    }
  })

  function send(method, params = {}) {
    const requestId = ++id
    return new Promise((resolve, reject) => {
      pending.set(requestId, message => message.error ? reject(new Error(message.error.message)) : resolve(message.result))
      socket.send(JSON.stringify({ id: requestId, method, params }))
    })
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }

  const q = JSON.stringify
  const text = (selector, expected) => until(
    () => evaluate(`document.querySelector(${q(selector + ":not([hidden])")})?.textContent.includes(${q(expected)})`),
    selector + ' contains ' + expected,
  )
  async function go(path, heading) {
    await evaluate('location.hash = ' + q(path))
    await text('h1', heading)
  }

  async function form(action, values = {}, scope = '') {
    const selector = scope + ' form[data-action="' + action + '"]'
    const target = selector.trim()
    await until(() => evaluate(`!!document.querySelector(${q(target)})?.querySelector("button:not(:disabled)")`), 'form ' + action)
    await evaluate(`(() => {
      const form = document.querySelector(${q(target)})
      if (form.closest('details')) form.closest('details').open = true
      for (const [field, value] of Object.entries(${q(values)})) form.elements.namedItem(field).value = value
      if (!form.checkValidity()) throw new Error('Invalid form: ' + [...form.elements].filter(element => element.validity && !element.validity.valid).map(element => element.name).join(', '))
      form.requestSubmit()
    })()`)
  }

  async function documentJourney() {
    const forms = '[data-action='
    const proofEmail = process.env.EDI_SMOKE_DOCUMENT_READER_EMAIL
    const proofPassword = process.env.EDI_SMOKE_DOCUMENT_READER_PASSWORD ?? adminPassword
    const pdf = process.env.EDI_SMOKE_DOCUMENT_PDF
    const docx = process.env.EDI_SMOKE_DOCUMENT_DOCX
    const malformed = process.env.EDI_SMOKE_DOCUMENT_MALFORMED
    assert(proofEmail && pdf && docx && malformed, 'Set the reader email and PDF, DOCX, and malformed fixture paths.')
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: profile })
    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Organization admin')
    const library = await evaluate('document.querySelector("a[href^=\\"#documents/\\"]").getAttribute("href").slice(1)')
    const org = library.split('/')[1]

    async function upload(path) {
      const main = await send('DOM.getDocument')
      const input = await send('DOM.querySelector', { nodeId: main.root.nodeId, selector: 'input[type=file]' })
      await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [resolve(path)] })
      await form('upload-document')
    }

    async function downloadMatches(path) {
      const filename = basename(path)
      await form('download-document')
      const original = await readFile(path)
      const saved = await until(async () => {
        const bytes = await readFile(join(profile, filename)).catch(() => null)
        return bytes?.length === original.length ? bytes : null
      }, 'download ' + filename)
      assert(saved.equals(original), 'downloaded bytes match ' + filename)
      await unlink(join(profile, filename))
    }

    const destinations = []
    await go('document-upload/' + org, 'Upload document')
    await until(() => evaluate('!!document.querySelector("input[type=file]")'), 'upload form')
    await upload(malformed)
    await text('#error', 'malformed')

    for (const fixture of [pdf, docx]) {
      await go(library, 'Documents')
      await go('document-upload/' + org, 'Upload document')
      await until(() => evaluate('!!document.querySelector("input[type=file]")'), 'upload form')
      await upload(fixture)
      await text('#status', 'Original uploaded')
      await text('h2', basename(fixture))
      const destination = await evaluate('location.hash.slice(1)')
      destinations.push(destination)
      await downloadMatches(fixture)
    }
    await go(library, 'Documents')
    await text('.document-list', basename(pdf))
    await text('.document-list', basename(docx))
    console.log('PASS PDF and DOCX upload, malformed-file error, library, details, and exact-byte original download')

    const pdfDetail = destinations[0]
    const access = pdfDetail.replace('document/', 'document-access/')
    const processing = 'processing/' + org
    const pdfId = pdfDetail.split('/').at(-1)
    const jobRow = '[data-document="' + pdfId + '"]'
    await go(processing, 'Processing jobs')
    const jobLink = jobRow + ' a[href^="#processing-job/"]'
    const jobPath = await until(() => evaluate(`document.querySelector(${q(jobLink)})?.getAttribute('href').slice(1)`), 'uploaded file processing job')
    await go(jobPath, 'Processing job')
    await text('h2', basename(pdf))
    await text('.details', 'Attempts')

    const retryable = await evaluate('!!document.querySelector("[data-action=retry-job]")')
    if (process.env.EDI_SMOKE_EXPECT_QUEUE_UNAVAILABLE) assert(retryable, 'test queue reports an eligible failure')
    if (retryable) {
      await text('.details', 'Failure code')
      await go(processing, 'Processing jobs')
      await form('filter-jobs', { status: 'failed' })
      await until(() => evaluate(`location.hash.includes('status=failed') && !!document.querySelector(${q(jobLink)})`), 'failed-job filter')
      await go(jobPath, 'Processing job')
      await form('retry-job')
      if (process.env.EDI_SMOKE_EXPECT_QUEUE_UNAVAILABLE) {
        await text('#error', 'queue is unavailable')
        await text('.details', 'QUEUE_UNAVAILABLE')
      } else {
        await until(() => evaluate('!document.querySelector("#status")?.hidden && (!!document.querySelector("#status")?.textContent || !document.querySelector("#error")?.hidden)'), 'retry result')
      }
    }
    console.log('PASS processing job list, job details, and eligible retry controls')
    await form('logout')
    await text('h1', 'Sign in')
    await form('login', { email: proofEmail, password: proofPassword })
    await text('.details', 'Employee')
    await go(processing, 'Access unavailable')
    await go(pdfDetail, 'Access unavailable')
    await text('main', 'unavailable in the selected organization')
    await form('logout')
    await text('h1', 'Sign in')

    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Organization admin')
    await go(access, 'Document access')
    const reader = await until(() => evaluate(`[...document.querySelectorAll('select[name=member] option')]
      .find(option => option.textContent.includes(${q(proofEmail)}))?.value`), 'reader member')
    await form('grant-document', { member: reader })
    await text('#status', 'Read access granted')
    await form('logout')
    await text('h1', 'Sign in')

    await form('login', { email: proofEmail, password: proofPassword })
    await text('.details', 'Employee')
    await go(processing, 'Access unavailable')
    await go(pdfDetail, 'Document details')
    await text('h2', basename(pdf))
    assert.equal(await evaluate('document.querySelector("[data-action=delete-document]") === null'), true)
    await downloadMatches(pdf)
    await form('logout')
    await text('h1', 'Sign in')

    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Organization admin')
    await go(access, 'Document access')
    await form('revoke-document', {}, 'article:has(form[data-id="' + reader + '"])')
    await text('#status', 'Read access revoked')
    await form('logout')
    await text('h1', 'Sign in')

    await form('login', { email: proofEmail, password: proofPassword })
    await text('.details', 'Employee')
    await go(processing, 'Access unavailable')
    await go(pdfDetail, 'Access unavailable')
    await text('main', 'unavailable in the selected organization')
    await form('logout')
    await text('h1', 'Sign in')
    console.log('PASS private originals, administrator grant and revoke, and reader permission enforcement')

    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Organization admin')
    const multiEmail = process.env.EDI_SMOKE_MULTI_ORG_EMAIL
    const platformEmail = process.env.EDI_SMOKE_PLATFORM_EMAIL
    if (multiEmail && platformEmail) {
      await go(access, 'Document access')
      const multiMember = await until(() => evaluate(`[...document.querySelectorAll('select[name=member] option')]
        .find(option => option.textContent.includes(${q(multiEmail)}))?.value`), 'multi-organization member')
      await form('grant-document', { member: multiMember })
      await text('#status', 'Read access granted.')
      await form('logout')
      await text('h1', 'Sign in')

      await form('login', { email: multiEmail, password: adminPassword })
      await text('h1', 'Your account')
      const beacon = await evaluate(`[...document.querySelectorAll('select[name=org] option')]
        .find(option => option.value !== ${q(org)})?.value`)
      assert(beacon, 'multi-organization test account has a second membership')
      await form('switch', { org })
      await text('#status', 'Active organization updated.')
      await text('.details', 'Employee')
      await go(pdfDetail, 'Document details')
      await text('h2', basename(pdf))

      await send('Network.enable')
      const requests = []
      const observe = event => {
        const message = JSON.parse(event.data)
        if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url)
      }
      socket.addEventListener('message', observe)
      await go('documents/' + beacon, 'Switch organization')
      assert(!String(await evaluate('document.body.innerText')).includes(basename(pdf)))
      assert(!requests.some(url => new URL(url).pathname.endsWith('/organizations/' + beacon + '/documents')))
      await form('switch-document-org')
      socket.removeEventListener('message', observe)
      await text('h1', 'Documents')
      assert(!String(await evaluate('document.body.innerText')).includes(basename(pdf)))
      const forged = 'document/' + beacon + '/' + pdfId
      await go(forged, 'Access unavailable')
      await text('main', 'unavailable in the selected organization')
      await go(access, 'Access unavailable')
      await text('main', 'unavailable for your account')

      await go(pdfDetail, 'Switch organization')
      await form('switch-document-org')
      await text('h2', basename(pdf))
      await text('.workspace-label', 'Acme')

      const apiBase = process.env.EDI_SMOKE_API_URL ?? frontend + '/api/v1'
      const adminLogin = await fetch(apiBase + '/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: admin, password: adminPassword }),
      })
      assert.equal(adminLogin.status, 200)
      const credentials = await adminLogin.json()
      const headers = { Authorization: 'Bearer ' + credentials.access_token }
      try {
        const revoked = await fetch(apiBase + '/organizations/' + org + '/documents/' + pdfId +
          '/permissions/' + multiMember, { method: 'DELETE', headers })
        assert.equal(revoked.status, 204)
        await evaluate('document.querySelector("[data-reload]").click()')
        await text('h1', 'Access unavailable')
        assert.equal(await evaluate('document.querySelector("[data-action=download-document]")'), null)
      } finally {
        const loggedOut = await fetch(apiBase + '/auth/logout', { method: 'POST', headers })
        assert.equal(loggedOut.status, 204)
      }
      await form('logout')
      await text('h1', 'Sign in')

      await form('login', { email: platformEmail, password: adminPassword })
      await text('.details', 'Platform super admin')
      await go(pdfDetail, 'Access unavailable')
      await text('main', 'unavailable for your account')
      await form('logout')
      await text('h1', 'Sign in')
      await form('login', { email: admin, password: adminPassword })
      await text('.details', 'Organization admin')
      console.log('PASS explicit workspace switch, cross-tenant document ID rejection, per-tenant roles, revocation in an open session, and platform admin boundary')
    }
    for (const [index, destination] of destinations.entries()) {
      await go(destination, 'Document details')
      await text('h2', basename(index === 0 ? pdf : docx))
      const confirmation = destination.replace('document/', 'document-delete/')
      await go(confirmation, 'Confirm deletion')
      await text('.panel', 'Deletion cannot be undone.')
      await evaluate('document.querySelector(".panel a").click()')
      await text('h2', basename(index === 0 ? pdf : docx))
      await go(confirmation, 'Confirm deletion')
      await form('delete-document')
      await text('#status', 'Document deleted.')
    }
    await form('filter-documents', { status: 'deleted' })
    await text('.document-list', 'Deleted document')
    await go(pdfDetail, 'Document details')
    await text('h2', 'Deleted document')
    assert.equal(await evaluate('document.querySelector("[data-action=download-document]") === null'), true)
    await form('logout')
    await text('h1', 'Sign in')
    console.log('PASS confirmed deletion, deleted filter, and unavailable original after deletion')
  }
  async function searchJourney() {
    const { acme, beacon } = JSON.parse(await readFile(process.env.EDI_SMOKE_SEARCH_FIXTURES, 'utf8'))
    const employee = process.env.EDI_SMOKE_DOCUMENT_READER_EMAIL
    const multi = process.env.EDI_SMOKE_MULTI_ORG_EMAIL
    assert(employee && multi, 'Set the employee and multi-organization test emails.')
    const modes = ['keyword', 'semantic', 'hybrid']

    async function search(mode, visible, hidden) {
      await form('search-documents', { query: 'First digital page', mode })
      await until(() => evaluate('!!document.querySelector("#search-results section")'), mode + ' search response', 1500)
      const links = await evaluate('[...document.querySelectorAll("#search-results a")].map(a => a.getAttribute("href"))')
      if (visible) {
        assert(links.includes('#document/' + visible.org + '/' + visible.id), mode + ' shows the permitted source')
        await text('#search-results', visible.filename)
      }
      for (const document of hidden) {
        assert(!links.some(link => link.endsWith('/' + document.id)), mode + ' excludes restricted sources')
      }
    }

    async function logout() {
      await form('logout')
      await text('h1', 'Sign in')
    }

    await form('login', { email: employee, password: adminPassword })
    await text('.details', 'Employee')
    await go('search/' + acme.org, 'Search documents')
    for (const mode of modes) await search(mode, acme, [beacon])
    await text('#search-results', 'Page 1')
    await form('search-documents', { query: 'a '.repeat(260), mode: 'semantic' })
    await text('#error', 'exceeds the embedding token limit')
    assert.equal(await evaluate('document.querySelector("#search-results a")'), null)
    await form('search-documents', { query: '   ', mode: 'keyword' })
    await text('#error', 'Enter a search query')
    assert.equal(await evaluate('document.querySelector("#search-results a")'), null)
    await logout()

    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Organization admin')
    await go('search/' + acme.org, 'Search documents')
    for (const mode of modes) await search(mode, undefined, [acme, beacon])
    await go('document-access/' + acme.org + '/' + acme.id, 'Document access')
    const grantee = await until(() => evaluate(`[...document.querySelectorAll('select[name=member] option')]
      .find(option => option.textContent.includes(${q(multi)}))?.value`), 'multi-organization member')
    await form('grant-document', { member: grantee })
    await text('#status', 'Read access granted.')
    await logout()

    await form('login', { email: multi, password: adminPassword })
    await text('h1', 'Your account')
    await form('switch', { org: acme.org })
    await text('#status', 'Active organization updated.')
    await go('search/' + acme.org, 'Search documents')
    for (const mode of modes) await search(mode, acme, [beacon])

    const apiBase = process.env.EDI_SMOKE_API_URL ?? frontend + '/api/v1'
    const adminLogin = await fetch(apiBase + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin, password: adminPassword }),
    })
    assert.equal(adminLogin.status, 200)
    const credentials = await adminLogin.json()
    const headers = { Authorization: 'Bearer ' + credentials.access_token }
    try {
      const revoked = await fetch(apiBase + '/organizations/' + acme.org + '/documents/' + acme.id +
        '/permissions/' + grantee, { method: 'DELETE', headers })
      assert.equal(revoked.status, 204)
      for (const mode of modes) await search(mode, undefined, [acme, beacon])
    } finally {
      assert.equal((await fetch(apiBase + '/auth/logout', { method: 'POST', headers })).status, 204)
    }

    await go('search/' + beacon.org, 'Switch organization')
    assert.equal(await evaluate('document.querySelector("[data-action=search-documents]")'), null)
    await form('switch-document-org')
    await text('h1', 'Search documents')
    assert.equal(await evaluate('document.querySelector("#search-results a")'), null)
    for (const mode of modes) await search(mode, beacon, [acme])
    await text('#search-results', 'Text block 1')
    await text('#search-results', '<em>literal text</em>')
    assert.equal(await evaluate('document.querySelector(".search-passage em")'), null)
    await logout()
    console.log('PASS keyword, semantic, and hybrid search respect ownership, explicit grants, same-session revocation, and workspace isolation')
  }
  async function questionJourney() {
    const fixtures = JSON.parse(await readFile(process.env.EDI_SMOKE_ANSWER_FIXTURES, 'utf8'))
    const { acme, beacon } = fixtures
    const employee = process.env.EDI_SMOKE_DOCUMENT_READER_EMAIL
    const multi = process.env.EDI_SMOKE_MULTI_ORG_EMAIL
    assert(employee && multi, 'Set the employee and multi-organization test emails.')
    const question = 'What is the roof damage deductible?'

    async function ask(expected, source) {
      await form('ask-document-question', { question })
      const outcome = await until(() => evaluate(`(() => {
        const heading = document.querySelector('#answer-title')?.textContent
        const error = document.querySelector('#error')
        return heading || (error && !error.hidden ? error.textContent : '')
      })()`), 'question outcome', 1800)
      assert.equal(outcome, expected ? 'Answer' : 'Insufficient evidence')
      if (!expected) {
        await text('#question-result', 'enough accessible document evidence')
        assert.equal(await evaluate('document.querySelector("#question-result a")'), null)
        assert.equal(await evaluate('document.querySelector(".answer-text")'), null)
        return
      }
      await text('.answer-text', expected)
      await text('.answer-source blockquote', expected)
      const links = await evaluate('[...document.querySelectorAll(".answer-source a")].map(link => link.getAttribute("href"))')
      assert.deepEqual(links, ['#document/' + source.org + '/' + source.id])
      await text('.answer-source a', source.filename)
    }

    async function logout() {
      await form('logout')
      await text('h1', 'Sign in')
    }

    await form('login', { email: employee, password: adminPassword })
    await text('.details', 'Employee')
    await go('questions/' + acme.org, 'Ask a question')
    await ask()
    await logout()

    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Organization admin')
    await go('questions/' + acme.org, 'Ask a question')
    await ask('$750', acme)
    await text('.answer-source', 'Page 1')
    await evaluate('document.querySelector(".answer-source a").click()')
    await text('h2', acme.filename)
    await go('document-access/' + acme.org + '/' + acme.id, 'Document access')
    const recipient = await until(() => evaluate(`[...document.querySelectorAll('select[name=member] option')]
      .find(option => option.textContent.includes(${q(employee)}))?.value`), 'employee grant recipient')
    await form('grant-document', { member: recipient })
    await text('#status', 'Read access granted.')
    await logout()

    await form('login', { email: employee, password: adminPassword })
    await text('.details', 'Employee')
    await go('questions/' + acme.org, 'Ask a question')
    await ask('$750', acme)
    const base = process.env.EDI_SMOKE_API_URL ?? frontend + '/api/v1'
    const adminLogin = await fetch(base + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin, password: adminPassword }),
    })
    assert.equal(adminLogin.status, 200)
    const { access_token } = await adminLogin.json()
    const headers = { Authorization: 'Bearer ' + access_token }
    try {
      const grant = base + '/organizations/' + acme.org + '/documents/' + acme.id + '/permissions/' + recipient
      assert.equal((await fetch(grant, { method: 'DELETE', headers })).status, 204)
      await ask()
    } finally {
      assert.equal((await fetch(base + '/auth/logout', { method: 'POST', headers })).status, 204)
    }
    await logout()

    await form('login', { email: multi, password: adminPassword })
    await text('h1', 'Your account')
    await form('switch', { org: acme.org })
    await text('#status', 'Active organization updated.')
    await go('questions/' + acme.org, 'Ask a question')
    await ask()
    await go('questions/' + beacon.org, 'Switch organization')
    await form('switch-document-org')
    await text('h1', 'Ask a question')
    await ask('$999', beacon)
    await text('.answer-source', 'Text block 1')
    await logout()
    console.log('PASS real question answers, PDF and DOCX citations, grant and revoke, abstention, and tenant switching')
  }
  async function conversationJourney() {
    const { acme } = JSON.parse(await readFile(process.env.EDI_SMOKE_HISTORY_FIXTURES, 'utf8'))
    const multi = process.env.EDI_SMOKE_MULTI_ORG_EMAIL
    assert(multi, 'Set the multi-organization smoke test email.')
    const question = 'What is the roof damage deductible?'
    const apiBase = process.env.EDI_SMOKE_API_URL ?? frontend + '/api/v1'

    async function logout() {
      await form('logout')
      await text('h1', 'Sign in')
    }

    const adminLogin = await fetch(apiBase + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin, password: adminPassword }),
    })
    assert.equal(adminLogin.status, 200)
    const { access_token } = await adminLogin.json()
    const headers = { Authorization: 'Bearer ' + access_token }

    try {
      await form('login', { email: multi, password: adminPassword })
      await text('h1', 'Your account')
      await form('switch', { org: acme.org })
      await text('#status', 'Active organization updated.')
      const beacon = await evaluate(`[...document.querySelectorAll('select[name=org] option')]
        .find(option => option.value !== ${q(acme.org)})?.value`)
      assert(beacon, 'The fixture owner has two organization memberships.')
      const membersUrl = apiBase + '/organizations/' + acme.org + '/users'
      const members = await fetch(membersUrl, { headers })
      assert.equal(members.status, 200)
      const body = await members.json()
      const grantee = body.items.find(member => member.email === multi)
      assert(grantee, 'The history owner is an active member of Acme.')
      const grant = apiBase + '/organizations/' + acme.org + '/documents/' + acme.id +
        '/permissions/' + grantee.user_id

      const listing = 'conversations/' + acme.org
      await go(listing, 'Conversations')
      await form('start-conversation')
      await text('h1', 'Conversation')
      await text('main', 'No saved questions')
      const path = await evaluate('location.hash.slice(1)')
      const conversationId = path.split('/').at(-1)

      await form('save-conversation-question', { question })
      await text('#status', 'Question saved.')
      await text('.saved-turn h4', 'Insufficient evidence')
      assert.equal(await evaluate('document.querySelector(".answer-sources")'), null)

      assert.equal((await fetch(grant, { method: 'PUT', headers })).status, 204)
      await form('save-conversation-question', { question })
      await until(() => evaluate('!!document.querySelector(".saved-turn .answer-sources") || !document.querySelector("#error")?.hidden'), 'saved cited answer', 1800)
      await text('.saved-turn .answer-text', '$750')
      await text('.saved-turn .answer-source', 'Page 1')
      const citation = await evaluate('document.querySelector(".saved-turn .answer-source a").getAttribute("href")')
      assert.equal(citation, '#document/' + acme.org + '/' + acme.id)
      await evaluate('document.querySelector(".saved-turn .answer-source a").click()')
      await text('h2', acme.filename)

      await go(listing, 'Conversations')
      const row = '[href="#' + path + '"]'
      await until(() => evaluate(`!!document.querySelector(${q(row)})`), 'saved conversation in list')
      await evaluate(`document.querySelector(${q(row)}).click()`)
      await text('.saved-turn .answer-text', '$750')
      await evaluate('document.querySelector(".saved-turns").setAttribute("data-before-reload", "")')
      await send('Page.reload')
      await text('.saved-turns:not([data-before-reload]) .answer-text', '$750')
      const ids = await evaluate('[...document.querySelectorAll(".saved-turn [id]")].map(node => node.id)')
      assert(ids.length > 0 && new Set(ids).size === ids.length, 'Saved answers and citations have unique heading IDs.')

      assert.equal((await fetch(grant, { method: 'DELETE', headers })).status, 204)
      await until(() => evaluate(`(() => {
        const refresh = document.querySelector('[data-reload]')
        if (refresh?.textContent !== 'Refresh history') return false
        refresh.click()
        return true
      })()`), 'history refresh control')
      await text('.saved-turn h4', 'Saved answer unavailable')
      assert(await evaluate('[...document.querySelectorAll(".saved-turn h4")].some(item => item.textContent === "Insufficient evidence")'))
      assert.equal(await evaluate('document.querySelector(".answer-sources")'), null)
      assert.equal(await evaluate('document.querySelector(".saved-turns").textContent.includes("$750")'), false)

      assert.equal((await fetch(grant, { method: 'PUT', headers })).status, 204)
      await evaluate('document.querySelector(".saved-turns").setAttribute("data-before-reload", "")')
      await send('Page.reload')
      await text('.saved-turns:not([data-before-reload]) .answer-text', '$750')
      assert.equal((await fetch(grant, { method: 'DELETE', headers })).status, 204)

      const wrongTenant = 'conversation/' + beacon + '/' + conversationId
      await go(wrongTenant, 'Switch organization')
      await form('switch-document-org')
      await text('h1', 'Access unavailable')
      assert.equal(await evaluate('document.querySelector(".saved-turns")'), null)
      await logout()

      await form('login', { email: admin, password: adminPassword })
      await text('.details', 'Organization admin')
      await go(listing, 'Conversations')
      await until(() => evaluate('!!document.querySelector("[data-action=start-conversation]")'), 'administrator conversation list')
      assert.equal(await evaluate(`document.querySelector(${q(row)})`), null)
      await go(path, 'Access unavailable')
      assert.equal(await evaluate('document.querySelector(".saved-turns")'), null)
      await logout()
      console.log('PASS saved conversations, PDF citations, abstention, permission revocation and restoration, private ownership, and cross-tenant access denial')
      console.log('Synthetic conversation: ' + conversationId)
    } finally {
      assert.equal((await fetch(apiBase + '/auth/logout', { method: 'POST', headers })).status, 204)
    }
  }
  async function evaluationJourney() {
    const employee = process.env.EDI_SMOKE_DOCUMENT_READER_EMAIL
    const orgAdmin = process.env.EDI_SMOKE_ORG_ADMIN_EMAIL
    assert(employee && orgAdmin, 'Set the employee and organization admin test emails.')
    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Platform super admin')
    await go('organizations', 'Organizations')
    const orgSlug = process.env.EDI_SMOKE_EVALUATION_ORG_SLUG ?? 'edi-test-acme'
    const organizations = await until(() => evaluate(`(() => {
      const records = [...document.querySelectorAll('.record:has(a[href^="#evaluations/"])')]
      const map = Object.fromEntries(records.map(record => [
        record.querySelector('input[name=slug]').value,
        record.querySelector('a[href^="#evaluations/"]').getAttribute('href').split('/').at(-1),
      ]))
      return map[${q(orgSlug)}] && map['edi-test-beacon'] ? map : null
    })()`), 'active benchmark organizations')
    const org = organizations[orgSlug]
    const beacon = organizations['edi-test-beacon']
    const dashboard = 'evaluations/' + org
    await go(dashboard, 'Switch organization')
    await form('switch-document-org')
    await text('h1', 'Evaluations')
    await go('evaluation-dataset/' + org, 'Benchmark dataset')
    await text('main', 'synthetic-insurance-v1')
    await text('main', '100 labeled questions')
    await text('main', 'Review sample')
    let run
    let runPath
    if (process.env.EDI_SMOKE_EVALUATION_EXISTING_RUN) {
      const saved = JSON.parse(await readFile(process.env.EDI_SMOKE_EVALUATION_RUN_FILE, 'utf8'))
      assert.equal(saved.org, org)
      run = saved.run
      runPath = 'evaluation-run/' + org + '/' + run
      await go(runPath, 'Benchmark run')
    } else {
      await go(dashboard, 'Evaluations')
      await form('start-evaluation')
      await text('h1', 'Benchmark run')
      await text('#evaluation-progress', '0 of 200 cases processed')
      runPath = await evaluate('location.hash.slice(1)')
      run = runPath.split('/').at(-1)
      await writeFile(process.env.EDI_SMOKE_EVALUATION_RUN_FILE, JSON.stringify({ org, run }))
      console.log('Started benchmark run ' + run + ' on the existing backend.')
    }
    await text('#evaluation-comparison', '192-32')
    await text('#evaluation-comparison', '96-16')
    await text('#evaluation-comparison', 'Precision at 1')
    await until(() => evaluate(`(() => {
      const row = [...document.querySelectorAll('#evaluation-comparison tbody tr')]
        .find(item => item.cells[0].textContent === 'Cases completed')
      const failure = document.querySelector('#evaluation-progress .error')
      return failure ? failure.textContent : row && [...row.cells].slice(1).some(cell => Number(cell.textContent) > 0)
    })()`), 'measured results in the strategy comparison', 1500).then(result => assert.equal(result, true))
    await text('#evaluation-comparison', 'Citation validity')
    await text('#evaluation-comparison', '95th percentile latency')
    await text('#evaluation-cases summary', 'Case results (200)')
    await go(dashboard, 'Evaluations')
    await until(() => evaluate(`!!document.querySelector(${q('[href="#' + runPath + '"]')})`), 'run listed in dashboard')
    await go(runPath, 'Benchmark run')
    await text('#evaluation-comparison', 'Strategy comparison')
    await form('logout')
    await text('h1', 'Sign in')

    for (const email of [employee, orgAdmin]) {
      await form('login', { email, password: adminPassword })
      await text('h1', 'Your account')
      await go(dashboard, 'Access unavailable')
      assert.equal(await evaluate('document.querySelector("[data-action=start-evaluation]")'), null)
      assert.equal(await evaluate('document.querySelector("a[href^=\\"#evaluations/\\"]")'), null)
      await go(runPath, 'Access unavailable')
      await form('logout')
      await text('h1', 'Sign in')
    }

    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Platform super admin')
    await go('evaluation-run/' + beacon + '/' + run, 'Switch organization')
    await form('switch-document-org')
    await text('h1', 'Access unavailable')
    assert.equal(await evaluate('document.querySelector("#evaluation-comparison")'), null)
    await form('logout')
    await text('h1', 'Sign in')
    console.log('PASS platform evaluation access, benchmark results, and tenant, organization admin, and employee access denial')
  }
  async function playgroundJourney() {
    const employee = process.env.EDI_SMOKE_DOCUMENT_READER_EMAIL
    const orgAdmin = process.env.EDI_SMOKE_ORG_ADMIN_EMAIL
    assert(employee && orgAdmin, 'Set the employee and organization admin test emails.')
    await form('login', { email: admin, password: adminPassword })
    await text('.details', 'Platform super admin')
    await go('organizations', 'Organizations')
    const link = 'a[href^="#evaluations/"]'
    const dashboard = await until(() => evaluate(
      'document.querySelector(' + q(link) + ')?.getAttribute("href")?.slice(1)',
    ), 'platform evaluation link')
    await go(dashboard, 'Switch organization')
    await form('switch-document-org')
    await text('h1', 'Evaluations')
    const playground = 'evaluation-playground/' + dashboard.split('/').at(-1)
    await go(playground, 'RAG playground')
    await text('summary', 'Example questions')
    const prompts = await evaluate('Array.from(document.querySelectorAll("[data-copy-playground]"), button => button.dataset.copyPlayground)')
    assert.equal(prompts.length, 10)
    await send('Browser.grantPermissions', {
      origin: frontend,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    })
    const positive = prompts.find(prompt => prompt.includes('commercial storage'))
    assert(positive, 'The example list must include the Birch exclusion check.')
    await send('Page.bringToFront')
    const button = await evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-copy-playground]')]
        .find(item => item.dataset.copyPlayground === ${q(positive)})
      button.scrollIntoView({ block: 'center' })
      const { x, y, width, height } = button.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    })()`)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...button, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...button, button: 'left', clickCount: 1 })
    await text('#status', 'Question copied')
    const copied = await evaluate('navigator.clipboard.readText()')
    assert.equal(copied, positive)
    await form('ask-playground', { question: copied })
    await until(() => evaluate('!!document.querySelector("#playground-answer-heading")'), 'live model answer', 1800)
    const answer = await evaluate('document.querySelector("#playground-result .answer-text").textContent')
    assert.match(answer, /The Birch policy excludes losses caused by commercial storage[.]/)
    await text('#playground-result blockquote', 'commercial storage')
    assert.deepEqual(
      await evaluate('Array.from(document.querySelectorAll(".playground-chunks li"), item => item.value)'),
      [1, 2, 3, 4],
    )
    await text('.playground-chunks li', 'Chunk')
    await form('ask-playground', { question: prompts.at(-1) })
    await until(() => evaluate('document.querySelector("#playground-result")?.textContent.includes("Insufficient evidence")'), 'restricted prompt abstention', 1800)
    const sources = await evaluate('document.querySelector(".playground-chunks")?.textContent.toLowerCase()')
    assert(!sources?.includes('yew.txt') && !sources?.includes('zelkova.txt'))
    await form('logout')
    await text('h1', 'Sign in')
    for (const email of [orgAdmin, employee]) {
      await form('login', { email, password: adminPassword })
      await text('h1', 'Your account')
      await go(playground, 'Access unavailable')
      assert.equal(await evaluate('document.querySelector("#playground-question")'), null)
      await form('logout')
      await text('h1', 'Sign in')
    }
    console.log('PASS live RAG playground clipboard, ranked chunks, grounded answer, restricted-source abstention, and role restrictions')
  }

  await send('Page.enable')
  await send('Page.navigate', { url: frontend })
  await text('h1', 'Sign in')
  if (process.env.EDI_SMOKE_PLAYGROUND === '1') {
    await playgroundJourney()
  } else if (process.env.EDI_SMOKE_EVALUATION_RUN_FILE) {
    await evaluationJourney()
  } else if (process.env.EDI_SMOKE_HISTORY_FIXTURES) {
    await conversationJourney()
  } else if (process.env.EDI_SMOKE_ANSWER_FIXTURES) {
    await questionJourney()
  } else if (process.env.EDI_SMOKE_SEARCH_FIXTURES) {
    await searchJourney()
  } else if (process.env.EDI_SMOKE_DOCUMENT_PDF) {
    await documentJourney()
  } else {
    await authJourney()
  }

  async function authJourney() {
    await form('login', { email: admin, password: 'incorrect-password' })
    await text('#error', 'Invalid email or password')
    await form('login', { email: admin, password: adminPassword })
    await text('h1', 'Your account')
    assert.equal(await evaluate('localStorage.length + sessionStorage.length'), 0)
    const cookie = (await send('Network.getCookies', { urls: [frontend + '/api/v1/auth/refresh'] })).cookies.find(item => item.name === 'edi_refresh_token')
    assert(cookie?.httpOnly, 'refresh cookie is HttpOnly')
    await send('Page.reload')
    await text('h1', 'Your account')
    const rotated = (await send('Network.getCookies', { urls: [frontend + '/api/v1/auth/refresh'] })).cookies.find(item => item.name === 'edi_refresh_token')
    assert(rotated && rotated.value !== cookie.value, 'reload rotates the refresh cookie')
    console.log('PASS invalid login, valid login, HttpOnly cookie, and session restoration')

    const suffix = Date.now().toString(36)
    const name = 'Smoke organization ' + suffix
    const password = 'LocalSmokePassword123!'
    const orgAdmin = 'org-' + suffix + '@example.com'
    const employee = 'employee-' + suffix + '@example.com'
    const invitee = 'invite-' + suffix + '@example.com'

    await go('organizations', 'Organizations')
    await form('create-org', { name, slug: 'smoke-' + suffix, adminEmail: orgAdmin, adminName: 'Org Test Admin', adminPassword: password })
    await text('#status', 'Organization created')
    const org = await evaluate(`[...document.querySelectorAll('details.record')].find(item => item.textContent.includes(${q(name)})).querySelector('form').dataset.id`)
    const orgRecord = 'details.record:has(form[data-id="' + org + '"])'
    await form('update-org', { name: name + ' updated' }, orgRecord)
    await text('#status', 'Organization updated')
    await form('switch', {}, orgRecord)
    await text('#status', 'Active organization updated')
    await text('.details', org)
    await form('logout')
    await text('h1', 'Sign in')
    assert(!(await send('Network.getCookies', { urls: [frontend + '/api/v1/auth/refresh'] })).cookies.some(item => item.name === 'edi_refresh_token'))
    console.log('PASS platform organization creation, update, context switch, and logout')

    await form('login', { email: orgAdmin, password })
    await text('.details', 'Organization admin')
    await go('members/' + org, 'Members')
    await form('add-member', { email: employee, name: 'Test Employee', role: 'employee', password })
    await text('#status', 'Member added')
    const member = await evaluate(`[...document.querySelectorAll('details.record')].find(item => item.textContent.includes(${q(employee)})).querySelector('form').dataset.id`)
    const memberRecord = 'details.record:has(form[data-id="' + member + '"])'
    await form('update-member', { name: 'Updated Employee' }, memberRecord)
    await text('#status', 'Member updated')
    await form('deactivate-member', {}, memberRecord)
    await text('#status', 'Membership deactivated')

    async function emailLinks(address) {
      const message = await until(async () => {
        const response = await fetch(inbox + '/api/v1/messages')
        assert.equal(response.status, 200, 'Mailpit inbox is reachable')
        const { messages } = await response.json()
        return messages.find(item => item.To.some(recipient => recipient.Address === address))
      }, 'email for ' + address)
      const response = await fetch(inbox + '/api/v1/message/' + message.ID)
      assert.equal(response.status, 200)
      const { Text, HTML } = await response.json()
      assert(HTML.includes('Accept invitation') && HTML.includes('Reject invitation'))
      const open = label => {
        const target = Text.split(/\r?\n/).find(line => line.startsWith(label + ': '))
        assert(target, label + ' link is present in the email')
        const url = new URL(target.slice(label.length + 2))
        assert.equal(url.origin, new URL(frontend).origin)
        return url.href
      }
      return { accept: open('Accept'), reject: open('Reject') }
    }

    await go('invitations/' + org, 'Invitations')
    await form('invite', { email: 'revoke-' + suffix + '@example.com', role: 'employee' })
    await text('#status', 'Invitation email sent')
    await form('revoke')
    await text('#status', 'Invitation revoked')

    const rejectedEmail = 'reject-' + suffix + '@example.com'
    await form('invite', { email: rejectedEmail, role: 'employee' })
    await text('#status', 'Invitation email sent')
    const rejected = await emailLinks(rejectedEmail)
    await send('Page.navigate', { url: rejected.reject })
    await text('h1', 'Reject invitation')
    await until(() => evaluate('!!document.querySelector("form[data-action=reject-invitation]")'), 'reject confirmation')
    assert.equal(await evaluate('document.querySelector("input[type=password]") === null'), true)
    await go('invitations/' + org, 'Invitations')
    await text('.record', 'pending')
    await send('Page.navigate', { url: rejected.reject })
    await form('reject-invitation')
    await text('h1', 'Invitation rejected')
    await send('Page.navigate', { url: rejected.accept })
    await text('h1', 'Invitation unavailable')
    await go('invitations/' + org, 'Invitations')
    await text('.record', 'rejected')

    await form('invite', { email: invitee, role: 'employee' })
    await text('#status', 'Invitation email sent')
    const invited = await emailLinks(invitee)
    await form('logout')
    await text('h1', 'Sign in')
    await send('Page.navigate', { url: invited.accept })
    await text('legend', 'Terms of access')
    assert.equal(await evaluate('document.querySelector("input[type=password]") === null'), true)
    assert.equal(await evaluate('document.querySelector("form[data-action=invitation-terms]").checkValidity()'), false)
    assert(!String(await evaluate('location.href')).includes('token='))
    await evaluate('document.querySelector("input[name=terms]").checked = true')
    await form('invitation-terms')
    await text('h1', 'Set up access')
    await form('accept', { password, confirmation: password + 'x', name: 'Invited Employee' })
    await text('#error', 'The passwords do not match')
    await form('accept', { password, confirmation: password, name: 'Invited Employee' })
    await text('h1', 'Invitation accepted')
    await go('sign-in', 'Sign in')
    await form('login', { email: invitee, password })
    await text('.details', 'Employee')
    await go('members/' + org, 'Access unavailable')
    await go('organizations', 'Access unavailable')
    await go('account', 'Your account')
    await form('switch', { org })
    await text('#status', 'Active organization updated')
    await form('logout')
    await text('h1', 'Sign in')
    console.log('PASS member administration, SMTP invitation delivery, revocation, confirmed rejection, and terms-gated acceptance, and employee role restrictions')
  }
} finally {
  socket?.close()
  if (browser.exitCode === null) {
    const exited = new Promise(resolve => browser.once('exit', resolve))
    browser.kill()
    await Promise.race([exited, delay(2500)])
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {})
}