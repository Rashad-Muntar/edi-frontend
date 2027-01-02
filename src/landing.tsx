import type { ReactNode } from 'react'
import { ArrowRight, FileText, Layers3, ScanText, Search, ShieldCheck, TextQuote } from 'lucide-react'
import { Button } from '@/components/ui/button'
import './landing.css'

export function Landing({ themeButton }: { themeButton: ReactNode }) {
  const signIn = <a href="#sign-in" />

  return <div className="edi-landing">
    <header className="landing-header">
      <a className="landing-brand" href="/" aria-label="EDI home">
        <span className="landing-mark"><Layers3 aria-hidden="true" /></span>
        <span>EDI</span>
      </a>
      <div className="landing-actions">
        {themeButton}
        <Button variant="outline" nativeButton={false} render={signIn}>Sign in</Button>
      </div>
    </header>

    <main id="main" className="landing-main">
      <section className="landing-hero" aria-labelledby="landing-title">
        <p className="landing-kicker">Enterprise Document Intelligence</p>
        <h1 id="landing-title">Find what matters in<br className="hidden sm:block" /> your <span>documents.</span></h1>
        <p className="landing-intro">Search organizational documents and ask questions with answers you can trace to the source.</p>
        <Button className="landing-primary" nativeButton={false} render={<a href="#sign-in" />}>
          Sign in to EDI <ArrowRight data-icon="inline-end" aria-hidden="true" />
        </Button>
      </section>

      <section className="landing-grid" aria-label="Platform capabilities">
        <article className="landing-card landing-ingest">
          <ScanText className="landing-feature-icon" aria-hidden="true" />
          <h2>From files to searchable content</h2>
          <p>Process PDFs, scanned documents, and Word files in one library.</p>
          <ol className="landing-pipeline">
            <li><FileText aria-hidden="true" /> Original document</li>
            <li><ScanText aria-hidden="true" /> Text extraction</li>
            <li><Search aria-hidden="true" /> Search index</li>
          </ol>
        </article>

        <article className="landing-card landing-answers">
          <TextQuote className="landing-feature-icon" aria-hidden="true" />
          <h2>Answers with evidence</h2>
          <p>Ask in plain language and follow citations back to relevant passages.</p>
          <div className="landing-preview">
            <div><Search aria-hidden="true" /><span>What does the policy cover?</span></div>
            <div><FileText aria-hidden="true" /><span>Policy guide <span className="landing-page">Page 4</span></span></div>
          </div>
        </article>

        <article className="landing-card landing-access">
          <ShieldCheck className="landing-feature-icon" aria-hidden="true" />
          <h2>Access by organization</h2>
          <p>Keep each organization separate and control who can see individual documents.</p>
          <div className="landing-shield" aria-hidden="true"><ShieldCheck /></div>
        </article>
      </section>
    </main>

    <footer className="landing-footer">Enterprise Document Intelligence</footer>
  </div>
}
