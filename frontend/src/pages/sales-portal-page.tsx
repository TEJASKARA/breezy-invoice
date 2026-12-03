import { useCallback, useEffect, useMemo, useState } from "react"
import { Navigate, useNavigate } from "react-router-dom"
import {
  ArrowLeft, Building2, CheckCircle2, Copy, CreditCard, ExternalLink, LoaderCircle, LogOut, Mail, MessageCircle,
  Phone, Plus, RefreshCw, Search, Send, UserPlus, Users, XCircle,
} from "lucide-react"

import { BrandMark } from "@/components/brand-mark"
import { BusinessSetupForm } from "@/components/business-setup-form"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { primaryCompanyFromSetup, type Setup } from "@/lib/mvp-store"
import {
  addSalesClientUser, cancelSalesPaymentLink, clearSalesMeCache, completeSalesClientSetup, createSalesClient,
  createSalesPaymentLink, formatRupees, formatSalesDate, loadSalesClient, loadSalesClients, loadSalesMe,
  lookupSalesClientGstin, planName, refreshSalesPaymentLink,
  type ClientUserRole, type SalesClientDetail, type SalesClientSummary, type SalesMe, type SalesPaymentLink, type StandardPlanKey,
} from "@/lib/sales-api"
import { supabase } from "@/lib/supabase"
import { cn } from "@/lib/utils"

const roleLabels: Record<string, string> = { owner: "Owner", admin: "Admin", hr: "HR", accountant: "Accountant", viewer: "Viewer", custom: "Custom" }
const roleHelp: Record<ClientUserRole, string> = {
  admin: "Everything except billing",
  accountant: "Invoices, expenses and exports",
  hr: "Employees and payslips",
  viewer: "Read only",
}

const errorText = (value: unknown, fallback: string) => (value instanceof Error && value.message ? value.message : fallback)

function Notice({ tone, children }: { tone: "ok" | "error"; children: React.ReactNode }) {
  return tone === "ok"
    ? <p role="status" className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200"><CheckCircle2 className="mt-0.5 size-4 shrink-0" />{children}</p>
    : <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{children}</p>
}

function statusBadge(client: SalesClientSummary) {
  if (!client.setup_completed) return <Badge variant="secondary">Setup pending</Badge>
  if (client.subscription_status === "active") return <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">{planName(client.plan_key)}</Badge>
  return <Badge variant="outline">Free</Badge>
}

const linkStatus: Record<string, string> = { created: "Awaiting payment", paid: "Paid", cancelled: "Cancelled", expired: "Expired", failed: "Failed", creating: "Creating" }

export function SalesPortalPage() {
  const navigate = useNavigate()
  const [me, setMe] = useState<SalesMe | null>(null)
  const [access, setAccess] = useState<"loading" | "allowed" | "denied" | "inactive">("loading")
  const [clients, setClients] = useState<SalesClientSummary[]>([])
  const [listError, setListError] = useState("")
  const [query, setQuery] = useState("")
  const [selectedId, setSelectedId] = useState<string | "new" | null>(null)

  useEffect(() => {
    let active = true
    void loadSalesMe(true)
      .then((result) => {
        if (!active) return
        setMe(result)
        setAccess(!result.is_sales_rep ? "denied" : result.active ? "allowed" : "inactive")
      })
      .catch(() => { if (active) setAccess("denied") })
    return () => { active = false }
  }, [])

  const refreshList = useCallback(async () => {
    try { setClients(await loadSalesClients()); setListError("") }
    catch (error) { setListError(errorText(error, "Your clients could not be loaded.")) }
  }, [])

  useEffect(() => { if (access === "allowed") void refreshList() }, [access, refreshList])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return clients
    return clients.filter((client) => [client.firm_name, client.owner_name, client.owner_phone, client.owner_email, client.subscription_code, client.gstin]
      .some((value) => value?.toLowerCase().includes(needle)))
  }, [clients, query])

  async function signOut() {
    clearSalesMeCache()
    await supabase?.auth.signOut()
    window.location.assign("/login")
  }

  if (access === "loading") return <div className="grid min-h-svh place-items-center text-sm text-muted-foreground">Opening the sales portal…</div>
  if (access === "denied") return <Navigate to="/workspace" replace />

  return <div className="min-h-svh bg-muted/30">
    <header className="sticky top-0 z-20 border-b bg-background/95 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4">
        <BrandMark className="h-7" />
        <span className="hidden rounded-md bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary sm:inline">Sales portal</span>
        <div className="ml-auto flex items-center gap-2">
          <span className="hidden text-sm text-muted-foreground md:inline">{me?.full_name}{me ? ` · ${me.commission_percent}% commission` : ""}</span>
          <Button variant="ghost" size="sm" onClick={() => void signOut()}><LogOut />Sign out</Button>
        </div>
      </div>
    </header>

    {access === "inactive" ? <main className="mx-auto max-w-xl p-6"><Notice tone="error">Your sales access has been switched off. Contact ChanaX if you think this is a mistake.</Notice></main> : (
      <main className="mx-auto grid max-w-7xl gap-5 p-4 lg:grid-cols-[20rem_1fr] lg:p-6">
        <aside className={cn("space-y-3", selectedId && "hidden lg:block")}>
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold">My clients <span className="text-sm font-normal text-muted-foreground">({clients.length})</span></h1>
            <Button size="sm" onClick={() => setSelectedId("new")}><Plus />New client</Button>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Search clients" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Name, phone, GSTIN or code" className="pl-8" />
          </div>
          {listError ? <Notice tone="error">{listError}</Notice> : null}
          <ul className="space-y-2" aria-label="Clients">
            {filtered.map((client) => (
              <li key={client.workspace_id}>
                <button type="button" onClick={() => setSelectedId(client.workspace_id)} className={cn(
                  "w-full rounded-lg border bg-background p-3 text-left transition hover:border-primary/50",
                  selectedId === client.workspace_id && "border-primary ring-2 ring-primary/15",
                )}>
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 truncate font-medium">{client.firm_name || client.owner_name || "New client"}</span>
                    {statusBadge(client)}
                  </div>
                  <p className="mt-1 truncate text-xs text-muted-foreground">{client.owner_name}{client.owner_phone ? ` · ${client.owner_phone}` : ""}</p>
                </button>
              </li>
            ))}
          </ul>
          {!clients.length && !listError ? <p className="rounded-lg border border-dashed bg-background p-4 text-sm text-muted-foreground">No clients yet. Tap <strong>New client</strong> to create the first vendor's ChanaX account.</p> : null}
        </aside>

        <section className={cn("min-w-0", !selectedId && "hidden lg:block")}>
          {selectedId === "new" ? <NewClient
            onBack={() => setSelectedId(null)}
            onCreated={(client) => { void refreshList(); setSelectedId(client.workspace_id) }}
          /> : selectedId ? <ClientDetail
            key={selectedId}
            workspaceId={selectedId}
            plans={me?.plans || []}
            onBack={() => setSelectedId(null)}
            onChanged={() => void refreshList()}
          /> : <Card className="grid min-h-80 place-items-center border-dashed text-center"><CardContent className="space-y-3 pt-6">
            <Building2 className="mx-auto size-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">Select a client, or create a new one.</p>
            <Button onClick={() => setSelectedId("new")}><Plus />New client</Button>
            <Button variant="link" onClick={() => navigate("/workspace")}>Go to my own workspace</Button>
          </CardContent></Card>}
        </section>
      </main>
    )}
  </div>
}

function NewClient({ onBack, onCreated }: { onBack: () => void; onCreated: (client: SalesClientDetail) => void }) {
  const [fullName, setFullName] = useState("")
  const [phone, setPhone] = useState("")
  const [email, setEmail] = useState("")
  const [agreed, setAgreed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!agreed) { setError("Confirm that the owner agreed to create a ChanaX account."); return }
    setSaving(true); setError("")
    try {
      const result = await createSalesClient({ full_name: fullName.trim(), phone: phone.trim(), email: email.trim() })
      onCreated(result.client)
    } catch (caught) {
      setError(errorText(caught, "The client could not be created."))
    } finally {
      setSaving(false)
    }
  }

  return <Card>
    <CardHeader>
      <Button variant="ghost" size="sm" className="-ml-2 w-fit lg:hidden" onClick={onBack}><ArrowLeft />Clients</Button>
      <CardTitle>New client</CardTitle>
      <CardDescription>Creates the owner's ChanaX login. They sign in at chanax.in with their mobile number and an SMS code. You fill in the business details next.</CardDescription>
    </CardHeader>
    <CardContent>
      <form className="space-y-4" onSubmit={(event) => void submit(event)}>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2 sm:col-span-2"><Label htmlFor="client-owner-name">Owner's name</Label><Input id="client-owner-name" value={fullName} onChange={(event) => setFullName(event.target.value)} placeholder="Ravi Kumar" required maxLength={120} autoComplete="off" /></div>
          <div className="space-y-2"><Label htmlFor="client-owner-phone">Mobile number</Label><Input id="client-owner-phone" type="tel" inputMode="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="+91 98765 43210" required maxLength={20} autoComplete="off" /></div>
          <div className="space-y-2"><Label htmlFor="client-owner-email">Email (optional)</Label><Input id="client-owner-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="owner@business.in" maxLength={320} autoComplete="off" /></div>
        </div>
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border bg-muted/30 p-3">
          <input type="checkbox" checked={agreed} onChange={(event) => { setAgreed(event.target.checked); setError("") }} className="mt-0.5 size-4 accent-primary" />
          <span className="text-sm"><span className="block font-medium">The owner agreed to create a ChanaX account</span><span className="block text-xs text-muted-foreground">The account is recorded as created by you.</span></span>
        </label>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onBack}>Cancel</Button>
          <Button type="submit" disabled={saving || !fullName.trim() || !phone.trim()}>{saving ? <LoaderCircle className="animate-spin" /> : <UserPlus />}Create account</Button>
        </div>
      </form>
    </CardContent>
  </Card>
}

function ClientDetail({ workspaceId, plans, onBack, onChanged }: {
  workspaceId: string
  plans: SalesMe["plans"]
  onBack: () => void
  onChanged: () => void
}) {
  const [client, setClient] = useState<SalesClientDetail | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [notifyOnSetup, setNotifyOnSetup] = useState(true)

  useEffect(() => {
    let active = true
    void loadSalesClient(workspaceId)
      .then((result) => { if (active) setClient(result) })
      .catch((caught) => { if (active) setError(errorText(caught, "This client could not be loaded.")) })
    return () => { active = false }
  }, [workspaceId])

  const update = (next: SalesClientDetail, message = "") => {
    setClient(next)
    setNotice(message)
    setError("")
    onChanged()
  }

  async function submitSetup(setup: Setup) {
    const founderSetup: Setup = { ...setup, accountType: "founder" }
    const result = await completeSalesClientSetup({
      workspaceId,
      setup: founderSetup,
      entity: primaryCompanyFromSetup(founderSetup),
      notifyUser: notifyOnSetup,
    })
    update(result.client, result.message)
  }

  if (error && !client) return <div className="space-y-3"><Button variant="ghost" size="sm" className="lg:hidden" onClick={onBack}><ArrowLeft />Clients</Button><Notice tone="error">{error}</Notice></div>
  if (!client) return <div className="grid min-h-60 place-items-center text-sm text-muted-foreground"><LoaderCircle className="animate-spin" /></div>

  const title = client.firm_name || client.owner_name || "New client"
  const phoneDigits = (client.owner_phone || "").replace(/\D/g, "")

  return <div className="space-y-5">
    <Card>
      <CardHeader className="gap-3">
        <Button variant="ghost" size="sm" className="-ml-2 w-fit lg:hidden" onClick={onBack}><ArrowLeft />Clients</Button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="truncate text-xl">{title}</CardTitle>
            <CardDescription>{client.owner_name}{client.gstin ? ` · GSTIN ${client.gstin}` : ""}</CardDescription>
          </div>
          {statusBadge(client)}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          {client.owner_phone ? <Button asChild variant="outline" size="sm"><a href={`tel:${client.owner_phone}`}><Phone />{client.owner_phone}</a></Button> : null}
          {phoneDigits ? <Button asChild variant="outline" size="sm"><a href={`https://wa.me/${phoneDigits}`} target="_blank" rel="noreferrer"><MessageCircle />WhatsApp</a></Button> : null}
          {client.owner_email ? <Button asChild variant="outline" size="sm"><a href={`mailto:${client.owner_email}`}><Mail />{client.owner_email}</a></Button> : null}
        </div>
        <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3 sm:gap-3 xl:grid-cols-6">
          <Fact label="Subscription code" value={<span className="font-mono">{client.subscription_code || "—"}</span>} />
          <Fact label="Plan" value={client.subscription_status === "active" ? planName(client.plan_key) : "Free"} />
          <Fact label="Valid until" value={formatSalesDate(client.current_period_ends_at)} />
          <Fact label="Credits left" value={client.credits_remaining.toLocaleString("en-IN")} />
          <Fact label="Paid so far" value={formatRupees(client.paid_total_paise)} />
          <Fact label="Last sign-in" value={client.last_sign_in_at ? formatSalesDate(client.last_sign_in_at) : "Not yet"} />
        </dl>
        {notice ? <Notice tone="ok">{notice}</Notice> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
      </CardContent>
    </Card>

    {!client.setup_completed ? <>
      {client.owner_email ? <label className="flex cursor-pointer items-start gap-3 rounded-lg border bg-background p-3">
        <input type="checkbox" checked={notifyOnSetup} onChange={(event) => setNotifyOnSetup(event.target.checked)} className="mt-0.5 size-4 accent-primary" />
        <span className="text-sm"><span className="block font-medium">Email the owner when setup is done</span><span className="block text-xs text-muted-foreground">Sends "Your ChanaX account is ready" to {client.owner_email}.</span></span>
      </label> : null}
      <BusinessSetupForm
        accountType="founder"
        initialFirmName=""
        verifyGst={(gstin) => lookupSalesClientGstin(workspaceId, gstin)}
        onSubmit={submitSetup}
        title="Step 2 · Business details"
        description="Fill these in with the owner. A verified GSTIN fetches the registered details and adds the free credits."
        submitLabel="Save business details"
        savingLabel="Saving…"
      />
    </> : <>
      <PlanSection client={client} plans={plans} onUpdated={update} />
      <UsersSection client={client} onUpdated={update} />
    </>}
    <PaymentsSection client={client} onUpdated={update} />
  </div>
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="rounded-lg border bg-muted/20 p-2.5"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-0.5 font-medium">{value}</dd></div>
}

function LinkActions({ url, phone }: { url: string; phone: string }) {
  const [copied, setCopied] = useState(false)
  const text = `Pay for your ChanaX plan here: ${url}`
  return <div className="flex flex-wrap gap-2">
    <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(url).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 2000) })}><Copy />{copied ? "Copied" : "Copy link"}</Button>
    <Button asChild size="sm" variant="outline"><a href={`https://wa.me/${phone}?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer"><MessageCircle />Send on WhatsApp</a></Button>
    <Button asChild size="sm" variant="outline"><a href={url} target="_blank" rel="noreferrer"><ExternalLink />Open</a></Button>
  </div>
}

function PlanSection({ client, plans, onUpdated }: { client: SalesClientDetail; plans: SalesMe["plans"]; onUpdated: (client: SalesClientDetail, message?: string) => void }) {
  const [planKey, setPlanKey] = useState<StandardPlanKey>("annual")
  const [notify, setNotify] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [created, setCreated] = useState<SalesPaymentLink | null>(null)
  const phoneDigits = (client.owner_phone || "").replace(/\D/g, "")

  async function createLink() {
    setSaving(true); setError(""); setCreated(null)
    try {
      const result = await createSalesPaymentLink(client.workspace_id, planKey, notify)
      setCreated(result.link)
      onUpdated(result.client, notify ? "Payment link created and sent to the owner by SMS and email." : "Payment link created.")
    } catch (caught) {
      setError(errorText(caught, "The payment link could not be created."))
    } finally {
      setSaving(false)
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle className="flex items-center gap-2"><CreditCard className="size-4" />Subscription</CardTitle>
      <CardDescription>Choose a plan and send a Razorpay payment link. Credits and the plan period are added automatically when the owner pays.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <div className="grid grid-cols-2 gap-2 xl:grid-cols-4" role="radiogroup" aria-label="Plan">
        {plans.map((plan) => (
          <button key={plan.key} type="button" role="radio" aria-checked={planKey === plan.key} onClick={() => setPlanKey(plan.key)} className={cn(
            "rounded-lg border p-3 text-left transition hover:border-primary/50",
            planKey === plan.key && "border-primary bg-primary/5 ring-2 ring-primary/15",
          )}>
            <span className="block text-sm font-semibold">{plan.name}</span>
            <span className="mt-1 block text-lg font-bold">{formatRupees(plan.amount_paise)}</span>
            <span className="block text-xs text-muted-foreground">{formatRupees(plan.base_amount_paise)} + 18% GST</span>
            <span className="mt-2 block text-xs">{plan.credits.toLocaleString("en-IN")} credits · {plan.duration_months} month{plan.duration_months === 1 ? "" : "s"}</span>
          </button>
        ))}
      </div>
      <label className="flex cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" checked={notify} onChange={(event) => setNotify(event.target.checked)} className="size-4 accent-primary" />
        Razorpay also sends the link to {client.owner_phone || "the owner"}{client.owner_email ? ` and ${client.owner_email}` : ""}
      </label>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button disabled={saving || !plans.length} onClick={() => void createLink()}>{saving ? <LoaderCircle className="animate-spin" /> : <Send />}Create payment link</Button>
      {created?.short_url ? <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
        <p className="text-sm font-medium">{planName(created.plan_key)} · {formatRupees(created.amount_paise)}</p>
        <p className="break-all font-mono text-sm">{created.short_url}</p>
        <LinkActions url={created.short_url} phone={phoneDigits} />
      </div> : null}
    </CardContent>
  </Card>
}

function UsersSection({ client, onUpdated }: { client: SalesClientDetail; onUpdated: (client: SalesClientDetail, message?: string) => void }) {
  const [email, setEmail] = useState("")
  const [role, setRole] = useState<ClientUserRole>("accountant")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  async function addUser(event: React.FormEvent) {
    event.preventDefault()
    setSaving(true); setError("")
    try {
      const result = await addSalesClientUser(client.workspace_id, email.trim(), role)
      setEmail("")
      onUpdated(result.client, result.message)
    } catch (caught) {
      setError(errorText(caught, "The user could not be added."))
    } finally {
      setSaving(false)
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle className="flex items-center gap-2"><Users className="size-4" />Users</CardTitle>
      <CardDescription>People who can sign in to this business's ChanaX. The owner plus two users are included; more need an extra seat.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <ul className="divide-y rounded-lg border">
        {client.members.map((member) => (
          <li key={member.user_id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
            <span className="min-w-0"><span className="block truncate font-medium">{member.full_name || member.email || member.phone}</span><span className="block truncate text-xs text-muted-foreground">{[member.email, member.phone].filter(Boolean).join(" · ")}</span></span>
            <Badge variant={member.role === "owner" ? "default" : "outline"}>{roleLabels[member.role] || member.role}</Badge>
          </li>
        ))}
        {client.invitations.map((invitation) => (
          <li key={invitation.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
            <span className="min-w-0"><span className="block truncate font-medium">{invitation.email}</span><span className="block text-xs text-muted-foreground">Invitation sent · expires {formatSalesDate(invitation.expires_at)}</span></span>
            <Badge variant="secondary">{roleLabels[invitation.role] || invitation.role} · pending</Badge>
          </li>
        ))}
      </ul>
      <form className="grid gap-2 sm:grid-cols-[1fr_12rem_auto]" onSubmit={(event) => void addUser(event)}>
        <div className="space-y-1"><Label htmlFor="client-user-email" className="sr-only">User email</Label><Input id="client-user-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="accounts@business.in" required maxLength={320} autoComplete="off" /></div>
        <div className="space-y-1"><Label htmlFor="client-user-role" className="sr-only">Role</Label>
          <select id="client-user-role" value={role} onChange={(event) => setRole(event.target.value as ClientUserRole)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
            {(Object.keys(roleHelp) as ClientUserRole[]).map((key) => <option key={key} value={key}>{roleLabels[key]} — {roleHelp[key]}</option>)}
          </select>
        </div>
        <Button type="submit" disabled={saving || !email.trim()}>{saving ? <LoaderCircle className="animate-spin" /> : <UserPlus />}Add user</Button>
      </form>
      {error ? <Notice tone="error">{error}</Notice> : null}
    </CardContent>
  </Card>
}

function PaymentsSection({ client, onUpdated }: { client: SalesClientDetail; onUpdated: (client: SalesClientDetail, message?: string) => void }) {
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const phoneDigits = (client.owner_phone || "").replace(/\D/g, "")

  async function act(linkId: string, action: "refresh" | "cancel") {
    setBusy(linkId + action); setError("")
    try {
      const next = action === "refresh" ? await refreshSalesPaymentLink(client.workspace_id, linkId) : await cancelSalesPaymentLink(client.workspace_id, linkId)
      const link = next.payment_links.find((item) => item.id === linkId)
      onUpdated(next, action === "cancel" ? "Payment link cancelled." : link?.status === "paid" ? "Payment received. Credits and plan are active." : "Not paid yet.")
    } catch (caught) {
      setError(errorText(caught, "The payment link could not be updated."))
    } finally {
      setBusy("")
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle>Payment history</CardTitle>
      <CardDescription>Payment links and payments for this business. The owner sees the same payments in their workspace.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {client.payment_links.length ? <div className="space-y-2">
        <h3 className="text-sm font-medium">Payment links</h3>
        <ul className="divide-y rounded-lg border">
          {client.payment_links.map((link) => (
            <li key={link.id} className="space-y-2 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span><span className="font-medium">{planName(link.plan_key) !== "—" ? planName(link.plan_key) : link.description}</span> · {formatRupees(link.amount_paise)}<span className="block text-xs text-muted-foreground">Created {formatSalesDate(link.created_at)}{link.paid_at ? ` · paid ${formatSalesDate(link.paid_at)}` : ""}{link.sold_by_me ? "" : " · by ChanaX"}</span></span>
                <Badge variant={link.status === "paid" ? "default" : link.status === "created" ? "secondary" : "outline"}>{linkStatus[link.status] || link.status}</Badge>
              </div>
              {link.status === "created" && link.short_url ? <div className="flex flex-wrap gap-2">
                <LinkActions url={link.short_url} phone={phoneDigits} />
                <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => void act(link.id, "refresh")}>{busy === link.id + "refresh" ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}Check payment</Button>
                {link.sold_by_me ? <Button size="sm" variant="ghost" className="text-destructive" disabled={Boolean(busy)} onClick={() => void act(link.id, "cancel")}><XCircle />Cancel link</Button> : null}
              </div> : null}
            </li>
          ))}
        </ul>
      </div> : null}
      {client.payments.length ? <div className="space-y-2">
        <h3 className="text-sm font-medium">Payments</h3>
        <ul className="divide-y rounded-lg border">
          {client.payments.map((payment) => (
            <li key={payment.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
              <span><span className="font-medium">{planName(payment.plan_key)}</span> · {formatRupees(payment.amount_paise)}<span className="block text-xs text-muted-foreground">{formatSalesDate(payment.paid_at || payment.created_at)} · {payment.credits.toLocaleString("en-IN")} credits · {payment.duration_months} month{payment.duration_months === 1 ? "" : "s"}</span></span>
              <Badge variant={payment.status === "paid" ? "default" : "outline"}>{payment.status === "refunded" ? `Refunded ${formatRupees(payment.refunded_paise)}` : payment.status === "paid" ? "Paid" : payment.status}</Badge>
            </li>
          ))}
        </ul>
      </div> : null}
      {!client.payment_links.length && !client.payments.length ? <p className="text-sm text-muted-foreground">No payments yet.</p> : null}
    </CardContent>
  </Card>
}
