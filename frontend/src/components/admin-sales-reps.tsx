import { Fragment, useCallback, useEffect, useState } from "react"
import { ChevronDown, ChevronRight, IndianRupee, LoaderCircle, Pencil, UserPlus } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  addSalesRep, formatRupees, formatSalesDate, loadSalesRepClients, loadSalesReps, planName, recordSalesPayout, updateSalesRep,
  type SalesClientSummary, type SalesRepReport,
} from "@/lib/sales-api"

const errorText = (value: unknown, fallback: string) => (value instanceof Error && value.message ? value.message : fallback)

/** Platform admin: sales reps, their clients, commission earned, paid and owed. */
export function AdminSalesReps() {
  const [reps, setReps] = useState<SalesRepReport[] | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [expanded, setExpanded] = useState("")
  const [editing, setEditing] = useState("")
  const [payingOut, setPayingOut] = useState("")

  const refresh = useCallback(async () => {
    try { setReps(await loadSalesReps()); setError("") }
    catch (caught) { setError(errorText(caught, "Sales reps could not be loaded.")) }
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  const replace = (rep: SalesRepReport, message: string) => {
    setReps((current) => {
      const list = current || []
      return list.some((item) => item.user_id === rep.user_id) ? list.map((item) => item.user_id === rep.user_id ? rep : item) : [...list, rep]
    })
    setNotice(message)
    setError("")
    setEditing("")
    setPayingOut("")
  }

  const totals = (reps || []).reduce((sum, rep) => ({
    clients: sum.clients + rep.clients,
    sales: sum.sales + rep.sales_base_paise,
    owed: sum.owed + rep.commission_owed_paise,
  }), { clients: 0, sales: 0, owed: 0 })

  return <div className="space-y-5">
    <AddRep onAdded={replace} />

    <div className="grid gap-3 sm:grid-cols-4">
      <Tile label="Sales reps" value={String(reps?.filter((rep) => rep.active).length ?? "—")} />
      <Tile label="Clients signed" value={reps ? totals.clients.toLocaleString("en-IN") : "—"} />
      <Tile label="Sales (excl. GST)" value={reps ? formatRupees(totals.sales) : "—"} />
      <Tile label="Commission owed" value={reps ? formatRupees(totals.owed) : "—"} />
    </div>

    {notice ? <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200">{notice}</p> : null}
    {error ? <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p> : null}

    <Card>
      <CardHeader>
        <CardTitle>Sales team</CardTitle>
        <CardDescription>Commission is worked out on the plan price before GST, at the rate the rep had when they sent the payment link. Only paid links count.</CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        {!reps ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />Loading…</p> : !reps.length ? <p className="text-sm text-muted-foreground">No sales reps yet. Add one above.</p> : (
          <table className="w-full min-w-[56rem] text-sm">
            <thead><tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-2 pr-3 font-medium">Rep</th><th className="px-3 font-medium">Commission</th><th className="px-3 font-medium">Clients</th>
              <th className="px-3 font-medium">Paid sales</th><th className="px-3 text-right font-medium">Sales (excl. GST)</th><th className="px-3 text-right font-medium">Earned</th>
              <th className="px-3 text-right font-medium">Paid out</th><th className="px-3 text-right font-medium">Owed</th><th className="pl-3 text-right font-medium">Actions</th>
            </tr></thead>
            <tbody>
              {reps.map((rep) => <Fragment key={rep.user_id}>
                <tr className="border-b align-top">
                  <td className="py-3 pr-3">
                    <button type="button" className="flex items-start gap-1 text-left" onClick={() => setExpanded(expanded === rep.user_id ? "" : rep.user_id)} aria-expanded={expanded === rep.user_id}>
                      {expanded === rep.user_id ? <ChevronDown className="mt-0.5 size-4" /> : <ChevronRight className="mt-0.5 size-4" />}
                      <span><span className="block font-medium">{rep.full_name || "—"} {rep.active ? null : <Badge variant="outline" className="ml-1">Off</Badge>}</span><span className="block text-xs text-muted-foreground">{[rep.phone, rep.email].filter(Boolean).join(" · ")}</span></span>
                    </button>
                  </td>
                  <td className="px-3 py-3">{rep.commission_percent}%</td>
                  <td className="px-3 py-3">{rep.clients}</td>
                  <td className="px-3 py-3">{rep.paid_sales}</td>
                  <td className="px-3 py-3 text-right">{formatRupees(rep.sales_base_paise)}</td>
                  <td className="px-3 py-3 text-right">{formatRupees(rep.commission_earned_paise)}</td>
                  <td className="px-3 py-3 text-right">{formatRupees(rep.commission_paid_paise)}</td>
                  <td className="px-3 py-3 text-right font-semibold">{formatRupees(rep.commission_owed_paise)}</td>
                  <td className="py-2 pl-3 text-right"><div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => { setEditing(editing === rep.user_id ? "" : rep.user_id); setPayingOut("") }}><Pencil />Edit</Button>
                    <Button size="sm" variant="ghost" onClick={() => { setPayingOut(payingOut === rep.user_id ? "" : rep.user_id); setEditing("") }}><IndianRupee />Payout</Button>
                  </div></td>
                </tr>
                {editing === rep.user_id ? <tr className="border-b bg-muted/30"><td colSpan={9} className="p-3"><EditRep rep={rep} onSaved={replace} onCancel={() => setEditing("")} /></td></tr> : null}
                {payingOut === rep.user_id ? <tr className="border-b bg-muted/30"><td colSpan={9} className="p-3"><RecordPayout rep={rep} onSaved={replace} onCancel={() => setPayingOut("")} /></td></tr> : null}
                {expanded === rep.user_id ? <tr className="border-b bg-muted/20"><td colSpan={9} className="p-3"><RepDetails rep={rep} /></td></tr> : null}
              </Fragment>)}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  </div>
}

function Tile({ label, value }: { label: string; value: string }) {
  return <div className="rounded-lg border bg-background p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-lg font-semibold">{value}</p></div>
}

function AddRep({ onAdded }: { onAdded: (rep: SalesRepReport, message: string) => void }) {
  const [fullName, setFullName] = useState("")
  const [phone, setPhone] = useState("")
  const [email, setEmail] = useState("")
  const [commission, setCommission] = useState("10")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setSaving(true); setError("")
    try {
      const result = await addSalesRep({ full_name: fullName.trim(), phone: phone.trim(), email: email.trim(), commission_percent: Number(commission) })
      setFullName(""); setPhone(""); setEmail("")
      onAdded(result.rep, result.message)
    } catch (caught) {
      setError(errorText(caught, "The sales rep could not be added."))
    } finally {
      setSaving(false)
    }
  }

  const commissionValue = Number(commission)
  const valid = fullName.trim() && (phone.trim() || email.trim()) && commission !== "" && commissionValue >= 0 && commissionValue <= 100

  return <Card>
    <CardHeader>
      <CardTitle>Add a sales rep</CardTitle>
      <CardDescription>Uses their existing ChanaX login if the mobile number or email already has one; otherwise creates a login they sign in to with an SMS code. They then see the Sales portal.</CardDescription>
    </CardHeader>
    <CardContent>
      <form className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_8rem_auto] md:items-end" onSubmit={(event) => void submit(event)}>
        <div className="space-y-1.5"><Label htmlFor="rep-name">Name</Label><Input id="rep-name" value={fullName} onChange={(event) => setFullName(event.target.value)} required maxLength={120} autoComplete="off" /></div>
        <div className="space-y-1.5"><Label htmlFor="rep-phone">Mobile</Label><Input id="rep-phone" type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="+91 98765 43210" maxLength={20} autoComplete="off" /></div>
        <div className="space-y-1.5"><Label htmlFor="rep-email">Email (optional)</Label><Input id="rep-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={320} autoComplete="off" /></div>
        <div className="space-y-1.5"><Label htmlFor="rep-commission">Commission %</Label><Input id="rep-commission" type="number" min={0} max={100} step={0.5} value={commission} onChange={(event) => setCommission(event.target.value)} required /></div>
        <Button type="submit" disabled={saving || !valid}>{saving ? <LoaderCircle className="animate-spin" /> : <UserPlus />}Add rep</Button>
      </form>
      {error ? <p role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p> : null}
    </CardContent>
  </Card>
}

function EditRep({ rep, onSaved, onCancel }: { rep: SalesRepReport; onSaved: (rep: SalesRepReport, message: string) => void; onCancel: () => void }) {
  const [commission, setCommission] = useState(String(rep.commission_percent))
  const [active, setActive] = useState(rep.active)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const value = Number(commission)

  async function save() {
    setSaving(true); setError("")
    try {
      const result = await updateSalesRep(rep.user_id, { commission_percent: value, active })
      onSaved(result.rep, `${rep.full_name || "Sales rep"} updated.`)
    } catch (caught) {
      setError(errorText(caught, "The sales rep could not be updated."))
    } finally {
      setSaving(false)
    }
  }

  return <div className="flex flex-wrap items-end gap-3">
    <div className="space-y-1.5"><Label htmlFor={`commission-${rep.user_id}`}>Commission %</Label><Input id={`commission-${rep.user_id}`} type="number" min={0} max={100} step={0.5} value={commission} onChange={(event) => setCommission(event.target.value)} className="w-28" /></div>
    <label className="flex h-9 items-center gap-2 text-sm"><input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} className="size-4 accent-primary" />Sales access on</label>
    <Button size="sm" disabled={saving || commission === "" || value < 0 || value > 100} onClick={() => void save()}>{saving ? <LoaderCircle className="animate-spin" /> : null}Save</Button>
    <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
    <p className="w-full text-xs text-muted-foreground">A new rate applies to payment links sent from now on. Switching access off stops the rep using the portal; their clients keep their accounts.</p>
    {error ? <p role="alert" className="w-full text-sm text-destructive">{error}</p> : null}
  </div>
}

function RecordPayout({ rep, onSaved, onCancel }: { rep: SalesRepReport; onSaved: (rep: SalesRepReport, message: string) => void; onCancel: () => void }) {
  const [amount, setAmount] = useState(rep.commission_owed_paise > 0 ? String(rep.commission_owed_paise / 100) : "")
  const [paidOn, setPaidOn] = useState(() => new Date().toISOString().slice(0, 10))
  const [note, setNote] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const paise = Math.round(Number(amount) * 100)

  async function save() {
    setSaving(true); setError("")
    try {
      const result = await recordSalesPayout(rep.user_id, { amount_paise: paise, note: note.trim(), paid_on: paidOn })
      onSaved(result.rep, `Payout of ${formatRupees(paise)} recorded for ${rep.full_name || "the rep"}.`)
    } catch (caught) {
      setError(errorText(caught, "The payout could not be recorded."))
    } finally {
      setSaving(false)
    }
  }

  return <div className="flex flex-wrap items-end gap-3">
    <div className="space-y-1.5"><Label htmlFor={`payout-${rep.user_id}`}>Amount paid (₹)</Label><Input id={`payout-${rep.user_id}`} type="number" min={1} step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} className="w-36" /></div>
    <div className="space-y-1.5"><Label htmlFor={`payout-date-${rep.user_id}`}>Paid on</Label><Input id={`payout-date-${rep.user_id}`} type="date" value={paidOn} onChange={(event) => setPaidOn(event.target.value)} className="w-40" /></div>
    <div className="min-w-48 flex-1 space-y-1.5"><Label htmlFor={`payout-note-${rep.user_id}`}>Note</Label><Input id={`payout-note-${rep.user_id}`} value={note} onChange={(event) => setNote(event.target.value)} placeholder="e.g. November commission, UPI ref" maxLength={300} /></div>
    <Button size="sm" disabled={saving || !(paise >= 1)} onClick={() => void save()}>{saving ? <LoaderCircle className="animate-spin" /> : null}Record payout</Button>
    <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
    <p className="w-full text-xs text-muted-foreground">This records a payment you made outside ChanaX. Owed now: {formatRupees(rep.commission_owed_paise)}.</p>
    {error ? <p role="alert" className="w-full text-sm text-destructive">{error}</p> : null}
  </div>
}

function RepDetails({ rep }: { rep: SalesRepReport }) {
  const [clients, setClients] = useState<SalesClientSummary[] | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    void loadSalesRepClients(rep.user_id)
      .then((result) => { if (active) setClients(result) })
      .catch((caught) => { if (active) setError(errorText(caught, "Clients could not be loaded.")) })
    return () => { active = false }
  }, [rep.user_id])

  return <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
    <div>
      <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Clients</h4>
      {error ? <p className="text-sm text-destructive">{error}</p> : !clients ? <p className="text-sm text-muted-foreground">Loading…</p> : !clients.length ? <p className="text-sm text-muted-foreground">No clients yet.</p> : (
        <ul className="divide-y rounded-lg border bg-background">
          {clients.map((client) => <li key={client.workspace_id} className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-sm">
            <span className="min-w-0"><span className="block truncate font-medium">{client.firm_name || client.owner_name || "New client"}</span><span className="block text-xs text-muted-foreground">{client.owner_phone} · <span className="font-mono">{client.subscription_code}</span> · added {formatSalesDate(client.linked_at)}</span></span>
            <span className="flex items-center gap-2 text-xs"><span>{formatRupees(client.paid_total_paise)} paid</span><Badge variant={client.setup_completed ? (client.subscription_status === "active" ? "default" : "outline") : "secondary"}>{client.setup_completed ? (client.subscription_status === "active" ? planName(client.plan_key) : "Free") : "Setup pending"}</Badge></span>
          </li>)}
        </ul>
      )}
    </div>
    <div>
      <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Payouts</h4>
      {!rep.payouts.length ? <p className="text-sm text-muted-foreground">No payouts recorded.</p> : (
        <ul className="divide-y rounded-lg border bg-background">
          {rep.payouts.map((payout) => <li key={payout.id} className="flex justify-between gap-2 p-2.5 text-sm"><span><span className="block">{formatSalesDate(payout.paid_on)}</span>{payout.note ? <span className="block text-xs text-muted-foreground">{payout.note}</span> : null}</span><span className="font-medium">{formatRupees(payout.amount_paise)}</span></li>)}
        </ul>
      )}
    </div>
  </div>
}
