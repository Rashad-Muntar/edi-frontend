import { useEffect, useState } from 'react'
import { BookOpen, Building2, FileText, LayoutGrid, LogOut, MessageSquare, Moon, Search, Sun, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Landing } from './landing'
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar } from '@/components/ui/sidebar'

const icons = { account: LayoutGrid, documents: FileText, search: Search, questions: MessageSquare, conversations: BookOpen, members: Users, organizations: Building2, evaluations: LayoutGrid }

type Link = { path: string; label: string; selected: boolean }
type DashboardProps = {
  title: string
  body: string
  links: Link[]
  signedIn: boolean
  landing?: boolean
  workspace?: string
  notice: string
  busy: boolean
}

const themeKey = 'edi-theme'

function initialDark() {
  const saved = localStorage.getItem(themeKey)
  return saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
}

document.documentElement.classList.toggle('dark', initialDark())

function WorkspaceMenu({ links }: { links: Link[] }) {
  const { setOpenMobile } = useSidebar()
  return <nav aria-label="Workspace navigation">
    <SidebarMenu>
      {links.map(({ path, label, selected }) => {
        const Icon = icons[path.split('/')[0] as keyof typeof icons]
        return <SidebarMenuItem key={path}>
          <SidebarMenuButton isActive={selected} tooltip={label}
            render={<a href={'#' + path} aria-current={selected ? 'page' : undefined}
              onClick={() => setOpenMobile(false)} />}>
            <Icon /><span>{label}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      })}
    </SidebarMenu>
  </nav>
}

export function Dashboard({ title, body, links, signedIn, landing, workspace, notice, busy }: DashboardProps) {
  const [dark, setDark] = useState(initialDark)
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  function toggleTheme() {
    localStorage.setItem(themeKey, dark ? 'light' : 'dark')
    setDark(!dark)
  }

  const themeButton = <Button variant="ghost" size="icon" type="button" onClick={toggleTheme}
    aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}>{dark ? <Sun /> : <Moon />}</Button>
  if (landing) return <Landing themeButton={themeButton} />

  const brand = <a href={signedIn ? '#account' : '/'} className="flex items-center gap-2.5 text-sm font-semibold no-underline">
    <span className="grid size-8 place-items-center rounded-md bg-primary text-primary-foreground"><FileText className="size-4" /></span>
    <span>EDI Workspace</span>
  </a>

  const content = <section className={signedIn ? 'workspace-content' : 'access-card'}>
    <h1 tabIndex={-1}>{title}</h1>
    <p id="status" className="status" role="status">{notice}</p>
    <p id="error" className="error" role="alert" hidden />
    {title === 'Sign in' && !signedIn && body.includes('data-action="login"')
      ? <form data-action="login" className="form-stack">
          <label>Email address<Input name="email" type="email" autoComplete="username" required /></label>
          <label>Password<Input name="password" type="password" autoComplete="current-password" maxLength={256} required /></label>
          <Button type="submit">Sign in</Button>
        </form>
      : <div dangerouslySetInnerHTML={{ __html: body }} />}
  </section>

  if (!signedIn) return <>
    <header className="flex h-14 items-center justify-between border-b px-5">{brand}{themeButton}</header>
    <main id="main" className="access" aria-busy={busy}>{content}</main>
  </>

  return <SidebarProvider>
    <Sidebar collapsible="icon">
      <SidebarHeader className="overflow-hidden whitespace-nowrap p-3">{brand}</SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Workspace</SidebarGroupLabel>
          <SidebarGroupContent>
            <WorkspaceMenu links={links} />
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <form data-action="logout">
              <SidebarMenuButton type="submit" tooltip="Sign out"><LogOut /><span>Sign out</span></SidebarMenuButton>
            </form>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
    <SidebarInset>
      <header className="sticky top-0 z-10 flex h-14 items-center gap-3 border-b bg-background px-4">
        <SidebarTrigger aria-label="Toggle sidebar" />
        <span className="truncate border-l pl-3 text-sm text-muted-foreground">{workspace || 'Workspace'}</span>
        <div className="ml-auto">{themeButton}</div>
      </header>
      <main id="main" className="workspace" aria-busy={busy}>{content}</main>
    </SidebarInset>
  </SidebarProvider>
}
