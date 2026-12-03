import type { GstVerification } from "@/lib/gst-api"
import type { Company, Setup } from "@/lib/mvp-store"
import { supabase } from "@/lib/supabase"

const apiUrl = String(import.meta.env.VITE_API_URL || "").replace(/\/$/, "")

export type StandardPlanKey = "monthly" | "quarterly" | "annual" | "three_year"
export type ClientUserRole = "admin" | "hr" | "accountant" | "viewer"

export type SalesPlan = {
  key: StandardPlanKey
  name: string
  base_amount_paise: number
  gst_amount_paise: number
  amount_paise: number
  credits: number
  duration_months: number
}

export type SalesMe = {
  is_sales_rep: boolean
  active: boolean
  full_name: string
  email: string | null
  phone: string | null
  commission_percent: number
  plans: SalesPlan[]
}

export type SalesClientSummary = {
  workspace_id: string
  workspace_name: string | null
  subscription_code: string | null
  workspace_status: string | null
  owner_name: string | null
  owner_email: string | null
  owner_phone: string | null
  last_sign_in_at: string | null
  setup_completed: boolean
  firm_name: string | null
  gstin: string | null
  plan_key: string | null
  subscription_status: string | null
  current_period_ends_at: string | null
  credits_remaining: number
  paid_total_paise: number
  linked_at: string | null
}

export type SalesClientMember = {
  user_id: string
  full_name: string | null
  email: string | null
  phone: string | null
  role: string
  status: string
  joined_at: string | null
}

export type SalesClientInvitation = { id: string; email: string; role: string; expires_at: string | null; created_at: string | null }

export type SalesPaymentLink = {
  id: string
  plan_key: string | null
  description: string
  amount_paise: number
  base_amount_paise: number
  gst_amount_paise: number
  credits: number
  duration_months: number
  short_url: string | null
  status: string
  paid_at: string | null
  created_at: string | null
  sold_by_me: boolean
}

export type SalesPayment = {
  id: string
  plan_key: string
  amount_paise: number
  credits: number
  duration_months: number
  status: string
  refunded_paise: number
  paid_at: string | null
  created_at: string | null
}

export type SalesClientDetail = SalesClientSummary & {
  members: SalesClientMember[]
  invitations: SalesClientInvitation[]
  payment_links: SalesPaymentLink[]
  payments: SalesPayment[]
}

export type SalesPayout = { id: string; amount_paise: number; note: string; paid_on: string; created_at: string | null }

export type SalesRepReport = {
  user_id: string
  full_name: string
  email: string | null
  phone: string | null
  commission_percent: number
  active: boolean
  created_at: string | null
  clients: number
  paid_sales: number
  sales_base_paise: number
  sales_total_paise: number
  commission_earned_paise: number
  commission_paid_paise: number
  commission_owed_paise: number
  payouts: SalesPayout[]
}

async function salesRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!apiUrl) throw new Error("This service is temporarily unavailable. Please try again later.")
  if (!supabase) throw new Error("Your account connection is temporarily unavailable. Please try again later.")
  const { data, error } = await supabase.auth.getSession()
  if (error || !data.session?.access_token) throw new Error("Sign in again to continue.")
  const response = await fetch(`${apiUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${data.session.access_token}`, "Content-Type": "application/json", ...init.headers },
  })
  let payload: unknown = null
  try { payload = await response.json() } catch { /* handled below */ }
  if (!response.ok) {
    const raw = payload && typeof payload === "object" && "detail" in payload ? (payload as { detail?: unknown }).detail : ""
    const detail = Array.isArray(raw)
      ? raw.map((item) => (item && typeof item === "object" && "msg" in item ? String(item.msg).replace(/^Value error, /, "") : String(item))).join("; ")
      : String(raw || "")
    throw new Error(detail || `The request failed (HTTP ${response.status}). Please try again.`)
  }
  return payload as T
}

const json = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) })
const clientPath = (workspaceId: string) => `/api/v1/sales/clients/${encodeURIComponent(workspaceId)}`

let salesMeCache: Promise<SalesMe> | null = null

/** Whether the signed-in user has sales access. Cached for the page load. */
export function loadSalesMe(refresh = false) {
  if (!salesMeCache || refresh) {
    salesMeCache = salesRequest<SalesMe>("/api/v1/sales/me").catch((error) => {
      salesMeCache = null
      throw error
    })
  }
  return salesMeCache
}

export function clearSalesMeCache() {
  salesMeCache = null
}

export const loadSalesClients = () =>
  salesRequest<{ clients: SalesClientSummary[] }>("/api/v1/sales/clients").then((result) => result.clients)

export const createSalesClient = (input: { full_name: string; phone: string; email?: string }) =>
  salesRequest<{ client: SalesClientDetail; message: string }>("/api/v1/sales/clients", json({ ...input, email: input.email || null }))

export const loadSalesClient = (workspaceId: string) => salesRequest<SalesClientDetail>(clientPath(workspaceId))

export function lookupSalesClientGstin(workspaceId: string, gstin: string) {
  const query = new URLSearchParams({ gstin: gstin.trim().toUpperCase() })
  return salesRequest<GstVerification>(`${clientPath(workspaceId)}/gstin?${query}`)
}

export const completeSalesClientSetup = (input: { workspaceId: string; setup: Setup; entity: Company; notifyUser: boolean }) =>
  salesRequest<{ message: string; gst_verified: boolean; email_sent: boolean; client: SalesClientDetail }>(
    `${clientPath(input.workspaceId)}/setup`,
    json({ entity_id: input.entity.id, setup: input.setup, entity: input.entity, notify_user: input.notifyUser }),
  )

export const addSalesClientUser = (workspaceId: string, email: string, role: ClientUserRole) =>
  salesRequest<{ kind: "member" | "invitation"; email: string; email_sent: boolean; message: string; client: SalesClientDetail }>(
    `${clientPath(workspaceId)}/users`,
    json({ email, role }),
  )

export const createSalesPaymentLink = (workspaceId: string, planKey: StandardPlanKey, notifyCustomer: boolean) =>
  salesRequest<{ link: SalesPaymentLink; client: SalesClientDetail }>(
    `${clientPath(workspaceId)}/payment-links`,
    json({ plan_key: planKey, notify_customer: notifyCustomer }),
  )

export const refreshSalesPaymentLink = (workspaceId: string, linkId: string) =>
  salesRequest<SalesClientDetail>(`${clientPath(workspaceId)}/payment-links/${encodeURIComponent(linkId)}/refresh`, { method: "POST" })

export const cancelSalesPaymentLink = (workspaceId: string, linkId: string) =>
  salesRequest<SalesClientDetail>(`${clientPath(workspaceId)}/payment-links/${encodeURIComponent(linkId)}/cancel`, { method: "POST" })

// --- Platform admin ------------------------------------------------------------

export const loadSalesReps = () =>
  salesRequest<{ reps: SalesRepReport[] }>("/api/v1/admin/sales/reps").then((result) => result.reps)

export const addSalesRep = (input: { full_name: string; phone?: string; email?: string; commission_percent: number }) =>
  salesRequest<{ rep: SalesRepReport; message: string }>(
    "/api/v1/admin/sales/reps",
    json({ ...input, phone: input.phone || null, email: input.email || null }),
  )

export const updateSalesRep = (userId: string, input: { commission_percent: number; active: boolean }) =>
  salesRequest<{ rep: SalesRepReport; message: string }>(`/api/v1/admin/sales/reps/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  })

export const recordSalesPayout = (userId: string, input: { amount_paise: number; note: string; paid_on?: string }) =>
  salesRequest<{ rep: SalesRepReport; message: string }>(
    `/api/v1/admin/sales/reps/${encodeURIComponent(userId)}/payouts`,
    json({ ...input, paid_on: input.paid_on || null }),
  )

export const loadSalesRepClients = (userId: string) =>
  salesRequest<{ clients: SalesClientSummary[] }>(`/api/v1/admin/sales/reps/${encodeURIComponent(userId)}/clients`).then((result) => result.clients)

// --- Formatting ----------------------------------------------------------------

export const formatRupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`

export const formatSalesDate = (value: string | null) =>
  value ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—"

const planNames: Record<string, string> = {
  monthly: "Monthly",
  quarterly: "Quarterly",
  annual: "Annual",
  three_year: "Three year",
  free: "Free",
  custom_quote: "Custom quote",
  custom_monthly: "Custom monthly",
  custom_quarterly: "Custom quarterly",
  custom_annual: "Custom annual",
}

export const planName = (key: string | null) => (key ? planNames[key] || key : "—")
