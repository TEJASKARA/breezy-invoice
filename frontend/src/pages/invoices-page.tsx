import { useEntitySelection } from "@/lib/entity-selection"
import { customerErrorMessage } from "@/lib/customer-errors"
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { Download, Eye, FilePenLine, LoaderCircle, Plus, Search, Share2, Star, Trash2, TriangleAlert, Upload, X } from "lucide-react"
import { useLocation, useNavigate } from "react-router-dom"

import { InvoicePreview } from "@/components/invoice-preview"
import { DocumentShareDialog } from "@/components/document-share-dialog"
import { PageHeader } from "@/components/page-header"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { calculateInvoiceTotals } from "@/lib/invoice-calculations"
import { applyInvoiceTaxMode, gstRateOptions, inferInvoiceTaxMode, invoiceTaxError, recalculateDraftLineFromTaxable, recalculateDraftLineFromTotal, recalculateGstDraftLine, unitPriceFromTaxable, updateDraftQuantity, updateDraftUnitPrice, type GstTaxMode } from "@/lib/invoice-gst"
import { createDocumentLink, sendDocumentEmail, sendDocumentWhatsApp } from "@/lib/document-email-api"
import { freeAllowanceError, getFreeDocumentAllowance } from "@/lib/free-document-allowance"
import { verifyGstin } from "@/lib/gst-api"
import { cleanInvoiceFileName, createInvoicePdfFile, downloadInvoicePdf } from "@/lib/invoice-pdf"
import { nextInvoiceNumberForEntity, type Customer, type Invoice, type InvoiceCorrectionMethod, type InvoiceLineItem, type Proforma, useMvpStore } from "@/lib/mvp-store"
import { normalizeSpreadsheetDate, pickCell, readSpreadsheet } from "@/lib/spreadsheet"
import { bulkInvoiceTotals, existingInvoiceNumbers, invoiceNumberConflict, invoicePrefixWarning, parseBulkInvoiceRow, type SeenInvoiceNumbers } from "@/lib/bulk-invoice-import"
import { downloadZip } from "@/lib/zip-download"
import { sharePdfViaWhatsApp } from "@/lib/whatsapp-share"
import { useWorkspaceAccess } from "@/lib/workspace-access"
import { canRemoveChanaxBranding } from "@/lib/subscription-entitlements"
import { canDeleteInvoice } from "@/lib/invoice-deletion"
import { appPath } from "@/lib/guest-mode"

type ImportInvoice = Omit<Invoice, "id" | "number">
type ImportCustomer = Omit<Customer, "id">
type ManualCustomer = Omit<ImportCustomer, "entityId">
type DraftLineItem = Omit<InvoiceLineItem, "quantity" | "unitPrice" | "taxableAmount" | "cgstAmount" | "sgstAmount" | "igstAmount"> & {
  quantity: string
  unitPrice: string
  taxableAmount: string
  totalAmount: string
  cgstAmount: string
  sgstAmount: string
  igstAmount: string
  cgstRate: string
  sgstRate: string
  igstRate: string
  amountBasis: "taxable" | "total"
}
type InvoiceDraft = {
  showForm: boolean
  entityName: string
  companyName: string
  date: string
  status: "Draft" | "Generated"
  lineItems: DraftLineItem[]
  includesGst: boolean
  taxMode: GstTaxMode
  tdsAmount: string
  otherDeduction: string
  sourceProforma: { id: string; number: string } | null
  editingInvoiceId: string | null
  correctionSource: CorrectionSource | null
  validUntil?: string
  paymentDetails?: string
}
type CorrectionSource = {
  invoiceId: string
  invoiceNumber: string
  method: InvoiceCorrectionMethod
  reason: string
  referenceNumber?: string
}
const correctionLabels: Record<InvoiceCorrectionMethod, string> = {
  cancel_and_replace: "Cancel and replace (not reported / no IRN)",
  irn_cancelled_and_replace: "IRN cancelled within 24 hours, then replace",
  gstr1_amendment: "GSTR-1 amendment",
  credit_note: "Credit note",
  debit_note: "Debit note",
}
const roundMoney = (value: number) => Math.round(value * 100) / 100
const rateFromAmount = (amount: number, taxableAmount: number) => taxableAmount > 0 ? roundMoney(amount * 100 / taxableAmount) : 0
const clampRate = (value: string) => Math.min(100, Math.max(0, Number(value) || 0))
const recalculateDraftLine = recalculateGstDraftLine
const newDraftLine = (hsnSac = ""): DraftLineItem => ({
  id: crypto.randomUUID(),
  description: "",
  hsnSac,
  quantity: "1",
  unitPrice: "",
  taxableAmount: "",
  totalAmount: "",
  cgstAmount: "",
  sgstAmount: "",
  igstAmount: "",
  cgstRate: "",
  sgstRate: "",
  igstRate: "",
  amountBasis: "taxable",
})
const restoreDraftLine = (value: Partial<DraftLineItem>): DraftLineItem => {
  const taxableAmount = Math.max(0, Number(value.taxableAmount) || 0)
  const cgstAmount = Math.max(0, Number(value.cgstAmount) || 0)
  const sgstAmount = Math.max(0, Number(value.sgstAmount) || 0)
  const igstAmount = Math.max(0, Number(value.igstAmount) || 0)
  const totalAmount = Math.max(0, Number(value.totalAmount) || taxableAmount + cgstAmount + sgstAmount + igstAmount)
  return {
    ...newDraftLine(String(value.hsnSac || "")),
    ...value,
    id: String(value.id || crypto.randomUUID()),
    description: String(value.description || ""),
    quantity: String(value.quantity ?? "1"),
    unitPrice: String(value.unitPrice ?? (taxableAmount ? unitPriceFromTaxable(taxableAmount, Number(value.quantity ?? 1)) : "")),
    taxableAmount: taxableAmount ? String(taxableAmount) : "",
    totalAmount: totalAmount ? String(roundMoney(totalAmount)) : "",
    cgstAmount: cgstAmount ? String(cgstAmount) : "",
    sgstAmount: sgstAmount ? String(sgstAmount) : "",
    igstAmount: igstAmount ? String(igstAmount) : "",
    cgstRate: String(value.cgstRate || rateFromAmount(cgstAmount, taxableAmount) || ""),
    sgstRate: String(value.sgstRate || rateFromAmount(sgstAmount, taxableAmount) || ""),
    igstRate: String(value.igstRate || rateFromAmount(igstAmount, taxableAmount) || ""),
    amountBasis: value.amountBasis === "total" ? "total" : "taxable",
  }
}
const gstinPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const panPattern = /^[A-Z]{5}[0-9]{4}[A-Z]$/
const hsnSacPattern = /^(?:[0-9]{4}|[0-9]{6}|[0-9]{8})$/
const plusDays = (days: number) => { const value = new Date(); value.setDate(value.getDate() + days); return value.toISOString().slice(0, 10) }
const entityHsnCodes = (company: { hsnSac: string; hsnSacCodes?: string[] } | undefined) => [...new Set([...(company?.hsnSacCodes || []), company?.hsnSac || ""].filter(Boolean))]
const emptyManualCustomer = (): ManualCustomer => ({
  companyName: "",
  billingAddress: "",
  gstin: "",
  pan: "",
  premisesAddress: "",
  hsnSac: "",
})
const invoiceColumnsRequired = ["Customer Name", "Invoice Number", "Invoice Date", "Invoice Total or Taxable Amount"]
const invoiceColumnsB2b = ["GSTIN", "Billing Address", "HSN/SAC"]
const invoiceColumnsOptional = ["PAN", "Premises Address", "Description", "CGST", "SGST", "IGST", "TDS Amount", "Other Deduction", "Net Receivable", "Status"]

export function CustomersPage() {
  return <InvoicesPage view="customers" />
}

const NEW_CUSTOMER = "__new_customer__"

export function InvoicesPage({ view = "invoices" }: { view?: "invoices" | "customers" | "quotations" } = {}) {
  const customersOnly = view === "customers"
  /** Quotations use the same form, register and sharing as invoices. */
  const isQuotation = view === "quotations"
  const docLabel = isQuotation ? "Quotation" : "Invoice"
  const docWord = docLabel.toLowerCase()
  const { selectedEntityId, selectedEntity: workingEntity } = useEntitySelection()
  const { loading, setup, companies, customers, invoices, proformas, payslips, templateFor, addCustomers, updateCustomer, deleteCustomer, addInvoice, addInvoices, updateInvoice, replaceInvoice, deleteInvoice, addProforma, updateProforma, deleteProforma } = useMvpStore()
  const location = useLocation()
  const navigate = useNavigate()
  const { can, subscription, creditAccount, workspace, refresh } = useWorkspaceAccess()
  const canManage = can("invoices.manage") && !workingEntity?.transferredAt
  const brandingCanBeRemoved = canRemoveChanaxBranding(subscription)
  const invoiceAllowance = isQuotation
    ? getFreeDocumentAllowance(setup, subscription, creditAccount, "quotation", proformas.length)
    : getFreeDocumentAllowance(setup, subscription, creditAccount, "invoice", invoices.length + payslips.length)
  const [showForm, setShowForm] = useState(false)
  const [entityName, setEntityName] = useState(workingEntity?.companyName || "")
  const [bulkEntityName] = useState(workingEntity?.companyName || "")
  const customerEntityId = selectedEntityId
  const [companyName, setCompanyName] = useState("")
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10))
  const [status, setStatus] = useState<"Draft" | "Generated">("Draft")
  const [lineItems, setLineItems] = useState<DraftLineItem[]>([{ ...newDraftLine(), hsnSac: entityHsnCodes(workingEntity)[0] || "" }])
  const [includesGst, setIncludesGst] = useState(true)
  const [taxMode, setTaxMode] = useState<GstTaxMode>("split")
  const [tdsAmount, setTdsAmount] = useState("")
  const [otherDeduction, setOtherDeduction] = useState("")
  const [validUntil, setValidUntil] = useState(plusDays(15))
  const [paymentDetails, setPaymentDetails] = useState("")
  const [sourceProforma, setSourceProforma] = useState<{ id: string; number: string } | null>(null)
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null)
  const [correctionSource, setCorrectionSource] = useState<CorrectionSource | null>(null)
  const [correctionTarget, setCorrectionTarget] = useState<Invoice | null>(null)
  const [correctionMethod, setCorrectionMethod] = useState<InvoiceCorrectionMethod>("cancel_and_replace")
  const [correctionReason, setCorrectionReason] = useState("")
  const [correctionReference, setCorrectionReference] = useState("")
  const [correctionSaving, setCorrectionSaving] = useState(false)
  const [correctionError, setCorrectionError] = useState("")
  const [draftFormError, setDraftFormError] = useState("")
  const [invoiceSaving, setInvoiceSaving] = useState(false)
  const [preview, setPreview] = useState<ImportInvoice[]>([])
  const [pdfPreview, setPdfPreview] = useState<Invoice | null>(null)
  const [customerPreview, setCustomerPreview] = useState<ImportCustomer[]>([])
  const [bulkNewCustomers, setBulkNewCustomers] = useState<ImportCustomer[]>([])
  const [bulkDownloadPending, setBulkDownloadPending] = useState(false)
  const [bulkImportPending, setBulkImportPending] = useState(false)
  const [bulkImportMessage, setBulkImportMessage] = useState("")
  const [bulkImportHasError, setBulkImportHasError] = useState(false)
  const [bulkInvoicesSaved, setBulkInvoicesSaved] = useState(false)
  const [bulkRejections, setBulkRejections] = useState<{ row: number; reason: string }[]>([])
  const [bulkWarnings, setBulkWarnings] = useState<string[]>([])
  const [showDownloadChoices, setShowDownloadChoices] = useState(false)
  const [showManualCustomer, setShowManualCustomer] = useState(false)
  const [manualCustomer, setManualCustomer] = useState<ManualCustomer>(emptyManualCustomer)
  const [manualCustomerError, setManualCustomerError] = useState("")
  const [manualCustomerVerifying, setManualCustomerVerifying] = useState(false)
  const [notice, setNotice] = useState("")
  const [noticeIsError, setNoticeIsError] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [pendingCustomerDelete, setPendingCustomerDelete] = useState<string | null>(null)
  const [showAllInvoices, setShowAllInvoices] = useState(false)
  const [invoiceSearch, setInvoiceSearch] = useState("")
  const [invoiceEntityFilter, setInvoiceEntityFilter] = useState("")
  const [invoiceDateFilter, setInvoiceDateFilter] = useState("")
  const [invoiceAmountMin, setInvoiceAmountMin] = useState("")
  const [invoiceAmountMax, setInvoiceAmountMax] = useState("")
  const [shareTarget, setShareTarget] = useState<Invoice | null>(null)
  const invoiceFileInput = useRef<HTMLInputElement>(null)
  const customerFileInput = useRef<HTMLInputElement>(null)
  const bulkPreviewRef = useRef<HTMLDivElement>(null)
  const loadedDraftKey = useRef("")
  const selectedEntity = companies.find((company) => company.companyName === entityName)
  const selectedEntityHsnCodes = entityHsnCodes(selectedEntity)
  const selectedBulkEntity = companies.find((company) => company.companyName === bulkEntityName)
  const favouriteFirst = (a: Customer, b: Customer) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || a.companyName.localeCompare(b.companyName)
  const individualCustomers = customers.filter((customer) => customer.entityId === selectedEntity?.id).sort(favouriteFirst)
  const bulkCustomers = customers.filter((customer) => customer.entityId === selectedBulkEntity?.id)
  const visibleCustomers = customers.filter((customer) => customer.entityId === customerEntityId).sort(favouriteFirst)
  const isGstInvoice = includesGst
  const normalizedInvoiceSearch = invoiceSearch.trim().toLowerCase()
  const minimumInvoiceAmount = invoiceAmountMin === "" ? null : Number(invoiceAmountMin)
  const maximumInvoiceAmount = invoiceAmountMax === "" ? null : Number(invoiceAmountMax)
  const hasInvoiceFilters = Boolean(normalizedInvoiceSearch || invoiceEntityFilter || invoiceDateFilter || invoiceAmountMin || invoiceAmountMax)
  const registerDocuments: (Invoice & Partial<Proforma>)[] = isQuotation ? proformas : invoices
  const filteredInvoices = registerDocuments.filter((invoice) => {
    if (!workingEntity || (invoice.entityId ? invoice.entityId !== workingEntity.id : invoice.entityName !== workingEntity.companyName)) return false
    const searchableText = [invoice.sourceNumber, invoice.number, invoice.entityName, invoice.companyName, invoice.correctsInvoiceNumber, invoice.correction?.replacementInvoiceNumber]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
    if (normalizedInvoiceSearch && !searchableText.includes(normalizedInvoiceSearch)) return false
    if (invoiceEntityFilter && invoice.entityName !== invoiceEntityFilter) return false
    if (invoiceDateFilter && normalizeSpreadsheetDate(invoice.date) !== invoiceDateFilter) return false
    if (minimumInvoiceAmount !== null && Number.isFinite(minimumInvoiceAmount) && invoice.amount < minimumInvoiceAmount) return false
    if (maximumInvoiceAmount !== null && Number.isFinite(maximumInvoiceAmount) && invoice.amount > maximumInvoiceAmount) return false
    return true
  })
  const visibleInvoices = showAllInvoices ? filteredInvoices : filteredInvoices.slice(0, 5)
  const draftPrefix = isQuotation ? "chanax.quotation-form-draft" : "chanax.invoice-draft"
  const draftStorageKey = !customersOnly && workspace?.id && selectedEntityId ? `${draftPrefix}.${workspace.id}.${selectedEntityId}` : ""
  const templatePaymentDetails = (entityId?: string) => { const template = templateFor(entityId); return template.showQuotationPaymentDetails ? template.quotationPaymentDetails : "" }
  const showNotice = (text: string, isError = false) => { setNotice(text); setNoticeIsError(isError) }

  const verifyManualCustomerGstin = async () => {
    if (!workspace?.id) {
      setManualCustomerError("Your workspace is not ready. Refresh and try again.")
      return
    }
    if (!gstinPattern.test(manualCustomer.gstin)) {
      setManualCustomerError("Enter a valid 15-character GSTIN before verifying.")
      return
    }
    setManualCustomerVerifying(true)
    setManualCustomerError("")
    try {
      const result = await verifyGstin(manualCustomer.gstin, workspace.id)
      setManualCustomer((customer) => ({
        ...customer,
        companyName: result.trade_name || result.legal_name || customer.companyName,
        pan: result.pan || customer.pan,
        billingAddress: result.billing_address || customer.billingAddress,
        premisesAddress: result.premises_address || result.billing_address || customer.premisesAddress,
      }))
    } catch (error) {
      setManualCustomerError(customerErrorMessage(error, "GSTIN verification failed."))
    } finally {
      setManualCustomerVerifying(false)
    }
  }

  const clearInvoiceFilters = () => {
    setInvoiceSearch("")
    setInvoiceEntityFilter("")
    setInvoiceDateFilter("")
    setInvoiceAmountMin("")
    setInvoiceAmountMax("")
    setShowAllInvoices(false)
  }

  const parsedLineItems: InvoiceLineItem[] = lineItems.map((item) => ({
    id: item.id,
    description: item.description.trim(),
    hsnSac: item.hsnSac.trim(),
    quantity: Number(item.quantity),
    unitPrice: Number(item.unitPrice),
    taxableAmount: Number(item.taxableAmount) || 0,
    cgstAmount: Number(item.cgstAmount) || 0,
    sgstAmount: Number(item.sgstAmount) || 0,
    igstAmount: Number(item.igstAmount) || 0,
  }))
  const draftTotals = calculateInvoiceTotals(parsedLineItems)

  useEffect(() => {
    if (!draftStorageKey || loadedDraftKey.current === draftStorageKey) return
    loadedDraftKey.current = draftStorageKey
    const conversionId = (location.state as { convertProformaId?: string } | null)?.convertProformaId
    if (conversionId) return
    try {
      const saved = localStorage.getItem(draftStorageKey) || (isQuotation ? null : localStorage.getItem(`chanax.invoice-draft.${workspace?.id}`))
      if (!saved) return
      const draft = JSON.parse(saved) as Partial<InvoiceDraft>
      if (draft.entityName && draft.entityName !== workingEntity?.companyName) return
      setEntityName(String(draft.entityName || workingEntity?.companyName || ""))
      setCompanyName(String(draft.companyName || ""))
      if (draft.date) setDate(draft.date)
      if (draft.status === "Draft" || draft.status === "Generated") setStatus(draft.status)
      if (Array.isArray(draft.lineItems) && draft.lineItems.length) {
        setLineItems(draft.lineItems.map(restoreDraftLine))
        setTaxMode(draft.taxMode === "igst" || draft.taxMode === "split" ? draft.taxMode : inferInvoiceTaxMode(draft.lineItems))
      }
      setIncludesGst(typeof draft.includesGst === "boolean" ? draft.includesGst : true)
      setTdsAmount(String(draft.tdsAmount || ""))
      setOtherDeduction(String(draft.otherDeduction || ""))
      setSourceProforma(draft.sourceProforma || null)
      setEditingInvoiceId(draft.editingInvoiceId || null)
      setCorrectionSource(draft.correctionSource || null)
      if (draft.validUntil) setValidUntil(draft.validUntil)
      if (typeof draft.paymentDetails === "string") setPaymentDetails(draft.paymentDetails)
      setShowForm(Boolean(draft.showForm))
    } catch {
      localStorage.removeItem(draftStorageKey)
    }
  }, [draftStorageKey, isQuotation, location.state, workspace?.id, workingEntity?.companyName])

  useEffect(() => {
    if (!draftStorageKey || loadedDraftKey.current !== draftStorageKey || !showForm) return
    localStorage.setItem(draftStorageKey, JSON.stringify({
      showForm,
      entityName,
      companyName,
      date,
      status,
      lineItems,
      includesGst,
      taxMode,
      tdsAmount,
      otherDeduction,
      sourceProforma,
      editingInvoiceId,
      correctionSource,
      validUntil,
      paymentDetails,
    } satisfies InvoiceDraft))
  }, [companyName, correctionSource, date, draftStorageKey, editingInvoiceId, entityName, includesGst, lineItems, taxMode, otherDeduction, paymentDetails, showForm, sourceProforma, status, tdsAmount, validUntil])

  useEffect(() => {
    if (!preview.length || bulkImportPending || bulkImportHasError) return
    bulkPreviewRef.current?.focus({ preventScroll: true })
    bulkPreviewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [preview.length, bulkImportPending, bulkImportHasError])

  useEffect(() => {
    const conversionId = (location.state as { convertProformaId?: string } | null)?.convertProformaId
    if (isQuotation || !conversionId || loading) return
    const record = proformas.find((proforma) => proforma.id === conversionId)
    navigate(location.pathname, { replace: true, state: null })
    if (!record) {
      showNotice("That quotation could not be found. Refresh the page and try again.", true)
      return
    }
    if (record.convertedInvoiceId) {
      showNotice(`${record.number} has already been converted into an invoice.`, true)
      return
    }
    const recordEntity = companies.find((company) => company.id === record.entityId)
    const recordCustomer = customers.find((customer) => customer.id === record.customerId)
    if (!recordEntity || !recordCustomer) {
      showNotice("The quotation's issuing entity or customer is no longer available.", true)
      return
    }
    const sourceItems = record.lineItems?.length ? record.lineItems : [{
      id: crypto.randomUUID(),
      description: record.description || "",
      hsnSac: record.hsnSac || "",
      taxableAmount: record.taxableAmount || 0,
      cgstAmount: record.cgstAmount || 0,
      sgstAmount: record.sgstAmount || 0,
      igstAmount: record.igstAmount || 0,
    }]
    setEntityName(recordEntity.companyName)
    setCompanyName(recordCustomer.companyName)
    setDate(new Date().toISOString().slice(0, 10))
    setStatus("Generated")
    setIncludesGst(record.includesGst ?? (sourceItems.some((item) => (item.cgstAmount || 0) > 0 || (item.sgstAmount || 0) > 0 || (item.igstAmount || 0) > 0) || (recordEntity.hasGstin ?? Boolean(recordEntity.gstin))))
    setTaxMode(inferInvoiceTaxMode(sourceItems))
    setLineItems(sourceItems.map((item) => ({
      ...item,
      id: crypto.randomUUID(),
      quantity: String(('quantity' in item ? item.quantity : undefined) ?? 1),
      unitPrice: String(('unitPrice' in item ? item.unitPrice : undefined) ?? unitPriceFromTaxable(item.taxableAmount, Number(('quantity' in item ? item.quantity : undefined) ?? 1))),
      taxableAmount: String(item.taxableAmount || ""),
      totalAmount: String(roundMoney((item.taxableAmount || 0) + (item.cgstAmount || 0) + (item.sgstAmount || 0) + (item.igstAmount || 0)) || ""),
      cgstAmount: String(item.cgstAmount || ""),
      sgstAmount: String(item.sgstAmount || ""),
      igstAmount: String(item.igstAmount || ""),
      cgstRate: String(rateFromAmount(item.cgstAmount, item.taxableAmount) || ""),
      sgstRate: String(rateFromAmount(item.sgstAmount, item.taxableAmount) || ""),
      igstRate: String(rateFromAmount(item.igstAmount, item.taxableAmount) || ""),
      amountBasis: "taxable",
    })))
    setTdsAmount(record.tdsAmount ? String(record.tdsAmount) : "")
    setOtherDeduction(record.otherDeduction ? String(record.otherDeduction) : "")
    setSourceProforma({ id: record.id, number: record.number })
    setDraftFormError("")
    setShowForm(true)
    showNotice(`${record.number} is ready to review. Saving the invoice will use one credit.`)
    window.scrollTo({ top: 0, behavior: "smooth" })
  }, [companies, customers, isQuotation, loading, location.pathname, location.state, navigate, proformas])

  const fillFormFromInvoice = (invoice: Invoice, replacement: boolean) => {
    const sourceItems = invoice.lineItems?.length ? invoice.lineItems : [{
      id: crypto.randomUUID(),
      description: invoice.description || "",
      hsnSac: invoice.hsnSac || "",
      taxableAmount: invoice.taxableAmount || 0,
      cgstAmount: invoice.cgstAmount || 0,
      sgstAmount: invoice.sgstAmount || 0,
      igstAmount: invoice.igstAmount || 0,
    }]
    setEntityName(invoice.entityName || "")
    setCompanyName(invoice.companyName)
    setDate(replacement ? new Date().toISOString().slice(0, 10) : invoice.date)
    setStatus(replacement ? "Generated" : invoice.status === "Generated" ? "Generated" : "Draft")
    setIncludesGst(invoice.includesGst ?? (sourceItems.some((item) => (item.cgstAmount || 0) > 0 || (item.sgstAmount || 0) > 0 || (item.igstAmount || 0) > 0) || (selectedEntity?.hasGstin ?? Boolean(selectedEntity?.gstin))))
    setTaxMode(inferInvoiceTaxMode(sourceItems))
    setLineItems(sourceItems.map((item) => ({
      ...item,
      id: replacement ? crypto.randomUUID() : item.id,
      quantity: String(('quantity' in item ? item.quantity : undefined) ?? 1),
      unitPrice: String(('unitPrice' in item ? item.unitPrice : undefined) ?? unitPriceFromTaxable(item.taxableAmount, Number(('quantity' in item ? item.quantity : undefined) ?? 1))),
      taxableAmount: String(item.taxableAmount || ""),
      totalAmount: String(roundMoney((item.taxableAmount || 0) + (item.cgstAmount || 0) + (item.sgstAmount || 0) + (item.igstAmount || 0)) || ""),
      cgstAmount: String(item.cgstAmount || ""),
      sgstAmount: String(item.sgstAmount || ""),
      igstAmount: String(item.igstAmount || ""),
      cgstRate: String(rateFromAmount(item.cgstAmount, item.taxableAmount) || ""),
      sgstRate: String(rateFromAmount(item.sgstAmount, item.taxableAmount) || ""),
      igstRate: String(rateFromAmount(item.igstAmount, item.taxableAmount) || ""),
      amountBasis: "taxable",
    })))
    setTdsAmount(invoice.tdsAmount ? String(invoice.tdsAmount) : "")
    setOtherDeduction(invoice.otherDeduction ? String(invoice.otherDeduction) : "")
    setSourceProforma(!replacement && invoice.sourceProformaId && invoice.sourceProformaNumber
      ? { id: invoice.sourceProformaId, number: invoice.sourceProformaNumber }
      : null)
    setDraftFormError("")
    setShowForm(true)
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  const editDraftInvoice = (invoice: Invoice) => {
    setCorrectionSource(null)
    setEditingInvoiceId(invoice.id)
    fillFormFromInvoice(invoice, false)
    if (isQuotation) {
      const quotation = invoice as Proforma
      setValidUntil(quotation.validUntil || plusDays(15))
      setPaymentDetails(quotation.paymentDetails ?? templatePaymentDetails(quotation.entityId))
    }
    showNotice(`${invoice.sourceNumber || invoice.number} is open for editing. Saving changes does not use another credit.`)
  }

  const openCorrection = (invoice: Invoice) => {
    setCorrectionTarget(invoice)
    setCorrectionMethod("cancel_and_replace")
    setCorrectionReason("")
    setCorrectionReference("")
    setCorrectionError("")
  }

  const submitCorrection = async () => {
    if (!correctionTarget) return
    const reason = correctionReason.trim()
    const referenceNumber = correctionReference.trim()
    if (!reason) {
      setCorrectionError("Explain what was wrong with the original invoice.")
      return
    }
    if (correctionMethod !== "cancel_and_replace" && !referenceNumber) {
      setCorrectionError("Enter the IRN cancellation, amendment, credit-note, or debit-note reference.")
      return
    }
    const replacementMethod = correctionMethod === "cancel_and_replace" || correctionMethod === "irn_cancelled_and_replace"
    if (replacementMethod) {
      setEditingInvoiceId(null)
      setCorrectionSource({
        invoiceId: correctionTarget.id,
        invoiceNumber: correctionTarget.sourceNumber || correctionTarget.number,
        method: correctionMethod,
        reason,
        referenceNumber: referenceNumber || undefined,
      })
      fillFormFromInvoice(correctionTarget, true)
      setCorrectionTarget(null)
      showNotice(`${correctionTarget.sourceNumber || correctionTarget.number} remains unchanged until you save its replacement. The replacement will receive the next invoice number.`)
      return
    }
    setCorrectionSaving(true)
    setCorrectionError("")
    try {
      await updateInvoice(correctionTarget.id, {
        status: "Amended",
        correction: {
          method: correctionMethod,
          reason,
          referenceNumber,
          recordedAt: new Date().toISOString(),
        },
      })
      const correctedNumber = correctionTarget.sourceNumber || correctionTarget.number
      setCorrectionTarget(null)
      showNotice(`${correctedNumber} was marked as amended and its correction reference was recorded.`)
    } catch (error) {
      setCorrectionError(customerErrorMessage(error, "The correction could not be recorded."))
    } finally {
      setCorrectionSaving(false)
    }
  }

  const draftError = () => {
    if (!entityName || !companyName) return "Select the issuing entity and customer."
    if (!date) return `Select the ${docWord} date.`
    if (isQuotation && validUntil && validUntil < date) return "Valid until must be on or after the quotation date."
    if (parsedLineItems.some((item) => !Number.isFinite(item.quantity) || (item.quantity ?? 0) <= 0 || !Number.isFinite(item.unitPrice) || (item.unitPrice ?? 0) < 0)) return "Every line needs a quantity greater than zero and a valid non-negative unit price."
    if (parsedLineItems.some((item) => !item.description || item.taxableAmount <= 0)) return "Every line item needs a description and taxable amount greater than zero."
    if (parsedLineItems.some((item) => item.hsnSac && !hsnSacPattern.test(item.hsnSac))) return "HSN/SAC must contain 4, 6, or 8 digits."
    const taxError = invoiceTaxError({ gstTaxMode: taxMode, lineItems: parsedLineItems })
    if (taxError) return taxError
    return ""
  }

  const buildDraftInvoice = (): Invoice => ({
    id: "invoice-preview",
    number: isQuotation ? "Quotation" : nextInvoiceNumberForEntity(companies.find((company) => company.companyName === entityName), setup, invoices),
    entityId: companies.find((company) => company.companyName === entityName)?.id,
    entityName,
    customerId: individualCustomers.find((customer) => customer.companyName === companyName)?.id,
    companyName,
    date,
    description: parsedLineItems[0]?.description,
    hsnSac: parsedLineItems[0]?.hsnSac,
    taxableAmount: draftTotals.taxableAmount,
    cgstAmount: draftTotals.cgstAmount,
    sgstAmount: draftTotals.sgstAmount,
    igstAmount: draftTotals.igstAmount,
    amount: draftTotals.amount,
    tdsAmount: Number(tdsAmount) || 0,
    otherDeduction: Number(otherDeduction) || 0,
    netReceivable: draftTotals.amount - (Number(tdsAmount) || 0) - (Number(otherDeduction) || 0),
    lineItems: parsedLineItems,
    includesGst,
    gstTaxMode: taxMode,
    sourceProformaId: sourceProforma?.id,
    sourceProformaNumber: sourceProforma?.number,
    status,
    ...(isQuotation ? { validUntil, paymentDetails: paymentDetails.trim() } : {}),
  })

  const resetForm = () => {
    if (draftStorageKey) localStorage.removeItem(draftStorageKey)
    setEntityName(workingEntity?.companyName || "")
    setCompanyName("")
    setLineItems([{ ...newDraftLine(), hsnSac: entityHsnCodes(workingEntity)[0] || "" }])
    setIncludesGst(true)
    setTaxMode("split")
    setTdsAmount("")
    setOtherDeduction("")
    setSourceProforma(null)
    setEditingInvoiceId(null)
    setCorrectionSource(null)
    setValidUntil(plusDays(15))
    setPaymentDetails("")
    setDraftFormError("")
    setShowForm(false)
  }

  const save = async () => {
    const error = draftError()
    if (error) {
      setDraftFormError(error)
      return
    }
    if (!editingInvoiceId) {
      const allowanceError = freeAllowanceError(invoiceAllowance, 1)
      if (allowanceError) {
        setDraftFormError(allowanceError)
        return
      }
    }
    if (!editingInvoiceId && sourceProforma && proformas.find((record) => record.id === sourceProforma.id)?.convertedInvoiceId) {
      setDraftFormError(`${sourceProforma.number} has already been converted into an invoice.`)
      return
    }
    const { id: _id, number: _number, ...invoice } = buildDraftInvoice()
    setInvoiceSaving(true)
    setDraftFormError("")
    try {
      let savedInvoice: Invoice | null = null
      if (isQuotation) {
        const quotation = invoice as Omit<Proforma, "id" | "number">
        if (!quotation.entityId) throw new Error("Select the issuing entity.")
        if (editingInvoiceId) await updateProforma(editingInvoiceId, quotation)
        else await addProforma(quotation)
        await refresh()
        resetForm()
        showNotice(editingInvoiceId ? "The draft quotation was updated without using another credit." : "Quotation saved. One credit was used.")
        return
      }
      if (editingInvoiceId) {
        await updateInvoice(editingInvoiceId, invoice)
      } else if (correctionSource) {
        savedInvoice = await replaceInvoice(correctionSource.invoiceId, invoice, {
          method: correctionSource.method,
          reason: correctionSource.reason,
          referenceNumber: correctionSource.referenceNumber,
          recordedAt: new Date().toISOString(),
        })
      } else {
        savedInvoice = await addInvoice(invoice)
      }
      await refresh()
      resetForm()
      if (editingInvoiceId) {
        showNotice("The draft invoice was updated without using another credit.")
      } else if (correctionSource && savedInvoice) {
        showNotice(`${correctionSource.invoiceNumber} was cancelled and linked to replacement invoice ${savedInvoice.number}.`)
      } else {
        showNotice(sourceProforma && savedInvoice ? `${sourceProforma.number} was converted into invoice ${savedInvoice.number}.` : "Invoice saved to your workspace.")
      }
    } catch (saveError) {
      setDraftFormError(customerErrorMessage(saveError, `The ${docWord} could not be saved. Please try again.`))
    } finally {
      setInvoiceSaving(false)
    }
  }

  const viewDraft = () => {
    const error = draftError()
    if (error) {
      setDraftFormError(error)
      return
    }
    setDraftFormError(`For credit protection, a full document preview is available after the ${docWord} is saved. Review the totals above before saving; previewing does not use a credit.`)
  }

  const updateLineItem = (itemId: string, field: keyof DraftLineItem, value: string) => {
    setDraftFormError("")
    setLineItems((items) => items.map((item) => {
      if (item.id !== itemId) return item
      if (field === "quantity") return updateDraftQuantity(item, value)
      if (field === "unitPrice") return updateDraftUnitPrice(item, value)
      let updated = { ...item, [field]: value } as DraftLineItem
      if (field === "taxableAmount") {
        updated.amountBasis = "taxable"
        return recalculateDraftLineFromTaxable(updated)
      }
      if (field === "totalAmount") {
        updated.amountBasis = "total"
        return recalculateDraftLineFromTotal(updated)
      }
      if (field === "igstRate" && taxMode !== "igst" || (field === "cgstRate" || field === "sgstRate") && taxMode !== "split") return item
      if (field === "igstRate") {
        const rate = clampRate(value)
        updated.igstRate = value === "" ? "" : String(rate)
      }
      if (field === "igstRate" && Number(value) > 0) {
        updated.cgstRate = ""
        updated.sgstRate = ""
        updated.cgstAmount = ""
        updated.sgstAmount = ""
      }
      if (field === "cgstRate" || field === "sgstRate") {
        const rate = Math.min(50, clampRate(value))
        updated.cgstRate = value === "" ? "" : String(rate)
        updated.sgstRate = updated.cgstRate
      }
      if ((field === "cgstRate" || field === "sgstRate") && Number(value) > 0) {
        updated.igstRate = ""
        updated.igstAmount = ""
      }
      return recalculateDraftLine(updated)
    }))
  }

  const applyGstRateOption = (itemId: string, rate: number) => {
    setDraftFormError("")
    setLineItems((items) => items.map((item) => item.id === itemId ? applyInvoiceTaxMode(item, taxMode, rate) : item))
  }

  const changeInvoiceTaxMode = (mode: GstTaxMode) => {
    setTaxMode(mode)
    setDraftFormError("")
    setLineItems((items) => items.map((item) => applyInvoiceTaxMode(item, mode)))
  }

  const changeIncludesGst = (enabled: boolean) => {
    setIncludesGst(enabled)
    if (!enabled) setLineItems((items) => items.map((item) => applyInvoiceTaxMode(item, taxMode, 0)))
  }

  const moveToNextInvoiceField = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
    const target = event.target as HTMLElement
    if (!target.matches("input, select") || target.closest("[data-enter-navigation='off']")) return
    const container = event.currentTarget
    const fields = Array.from(container.querySelectorAll<HTMLElement>("input:not([type='hidden']):not(:disabled), select:not(:disabled)"))
      .filter((field) => field.offsetParent !== null)
    const index = fields.indexOf(target)
    if (index < 0 || index >= fields.length - 1) return
    event.preventDefault()
    fields[index + 1].focus()
  }

  const documentEntity = (invoice: Invoice) => companies.find((company) => invoice.entityId ? company.id === invoice.entityId : company.companyName === invoice.entityName)
  const pdfFile = async (input: Parameters<typeof createInvoicePdfFile>[0]) => {
    const file = await createInvoicePdfFile({ ...input, documentType: isQuotation ? "quotation" : "invoice" })
    return isQuotation ? { ...file, name: `${cleanInvoiceFileName(input.invoice.companyName)}_${input.invoice.number}_quotation.pdf` } : file
  }
  const downloadPdf = async (invoice: Invoice) => {
    try {
      const invoiceEntity = documentEntity(invoice)
      const invoiceTemplate = templateFor(invoiceEntity?.id)
      if (isQuotation) {
        await downloadInvoicePdf({ invoice, entity: invoiceEntity, customer: customers.find((customer) => customer.id === invoice.customerId), template: invoiceTemplate, canRemoveBranding: brandingCanBeRemoved, documentType: "quotation" })
        showNotice(`${invoice.number} downloaded.`)
        return
      }
      await downloadInvoicePdf({
        invoice,
        entity: invoiceEntity,
        customer: customers.find((customer) => customer.id === invoice.customerId)
          || customers.find((customer) => customer.entityId === invoiceEntity?.id && customer.companyName === invoice.companyName),
        template: invoiceTemplate,
        canRemoveBranding: brandingCanBeRemoved,
      })
      showNotice(`${invoice.sourceNumber || invoice.number} downloaded using the ${invoiceTemplate.preset} template${invoiceEntity ? ` for ${invoiceEntity.companyName}` : ""}.`)
    } catch (error) {
      showNotice(customerErrorMessage(error, `The ${docWord} PDF could not be created.`), true)
    }
  }

  const shareInvoiceOnWhatsApp = async (invoice: Invoice) => {
    const invoiceEntity = documentEntity(invoice)
    const customer = customers.find((item) => item.id === invoice.customerId)
      || customers.find((item) => item.entityId === invoiceEntity?.id && item.companyName === invoice.companyName)
    const result = await sharePdfViaWhatsApp({
      title: `${docLabel} ${invoice.sourceNumber || invoice.number}`,
      message: `${docLabel} ${invoice.sourceNumber || invoice.number} from ${invoiceEntity?.companyName || invoice.entityName || "our company"} for ${invoice.companyName}.`,
      createFile: () => pdfFile({ invoice, entity: invoiceEntity, customer, template: templateFor(invoiceEntity?.id), canRemoveBranding: brandingCanBeRemoved }),
    })
    if (result === "shared") showNotice(`${docLabel} prepared. Choose WhatsApp in the share panel to send the PDF.`)
    if (result === "opened") showNotice(`WhatsApp opened with the ${docWord} message. This browser cannot attach the generated PDF automatically.`)
  }

  const emailInvoice = async (invoice: Invoice, toEmail: string) => {
    if (!workspace?.id) throw new Error("Your workspace is not ready. Refresh and try again.")
    const invoiceEntity = documentEntity(invoice)
    const customer = customers.find((item) => item.id === invoice.customerId)
      || customers.find((item) => item.entityId === invoiceEntity?.id && item.companyName === invoice.companyName)
    const file = await pdfFile({ invoice, entity: invoiceEntity, customer, template: templateFor(invoiceEntity?.id), canRemoveBranding: brandingCanBeRemoved })
    const invoiceNumber = invoice.sourceNumber || invoice.number
    const message = await sendDocumentEmail({
      workspaceId: workspace.id,
      documentId: invoice.id,
      toEmail,
      documentType: isQuotation ? "quotation" : "invoice",
      documentNumber: invoiceNumber,
      subject: `${docLabel} ${invoiceNumber} from ${invoiceEntity?.companyName || invoice.entityName || "ChanaX"}`,
      message: `Hello,\n\nPlease find ${docWord} ${invoiceNumber} attached.\n\nRegards,\n${invoiceEntity?.companyName || invoice.entityName || "ChanaX"}`,
      filename: file.name,
      pdf: file.data,
    })
    showNotice(message)
  }

  const sendInvoiceOnWhatsApp = async (invoice: Invoice, toNumber: string) => {
    if (!workspace?.id) throw new Error("Your workspace is not ready. Refresh and try again.")
    const invoiceEntity = documentEntity(invoice)
    const customer = customers.find((item) => item.id === invoice.customerId)
      || customers.find((item) => item.entityId === invoiceEntity?.id && item.companyName === invoice.companyName)
    const file = await pdfFile({ invoice, entity: invoiceEntity, customer, template: templateFor(invoiceEntity?.id), canRemoveBranding: brandingCanBeRemoved })
    const invoiceNumber = invoice.sourceNumber || invoice.number
    const message = await sendDocumentWhatsApp({
      workspaceId: workspace.id,
      documentId: invoice.id,
      toNumber,
      documentType: isQuotation ? "quotation" : "invoice",
      documentNumber: invoiceNumber,
      message: `${docLabel} ${invoiceNumber} from ${invoiceEntity?.companyName || invoice.entityName || "our company"} for ${invoice.companyName}.`,
      senderCompanyName: invoiceEntity?.companyName || invoice.entityName || "",
      recipientCompanyName: customer?.companyName || invoice.companyName,
      filename: file.name,
      pdf: file.data,
    })
    showNotice(message)
  }

  const shareInvoiceLink = async (invoice: Invoice) => {
    if (!workspace?.id) throw new Error("Your workspace is not ready. Refresh and try again.")
    const invoiceEntity = documentEntity(invoice)
    const customer = customers.find((item) => item.id === invoice.customerId)
      || customers.find((item) => item.entityId === invoiceEntity?.id && item.companyName === invoice.companyName)
    const file = await pdfFile({ invoice, entity: invoiceEntity, customer, template: templateFor(invoiceEntity?.id), canRemoveBranding: brandingCanBeRemoved })
    return createDocumentLink({
      workspaceId: workspace.id,
      documentId: invoice.id,
      documentType: isQuotation ? "quotation" : "invoice",
      documentNumber: invoice.sourceNumber || invoice.number,
      senderCompanyName: invoiceEntity?.companyName || invoice.entityName || "",
      filename: file.name,
      pdf: file.data,
    })
  }

  const downloadBulkInvoiceZip = async () => {
    if (!selectedBulkEntity || !preview.length) return
    setBulkDownloadPending(true)
    try {
      const files = []
      for (const [index, importedInvoice] of preview.entries()) {
        const invoice: Invoice = {
          ...importedInvoice,
          id: `bulk-invoice-${index}`,
          number: importedInvoice.sourceNumber || `BULK-${index + 1}`,
        }
        const savedCustomer = bulkCustomers.find((customer) => customer.companyName.trim().toLowerCase() === invoice.companyName.trim().toLowerCase())
        const newCustomer = bulkNewCustomers.find((customer) => customer.companyName.trim().toLowerCase() === invoice.companyName.trim().toLowerCase())
        const customer = savedCustomer || (newCustomer ? { ...newCustomer, id: `bulk-customer-${index}` } : undefined)
        files.push(await createInvoicePdfFile({ invoice, entity: selectedBulkEntity, customer, template: templateFor(selectedBulkEntity.id), canRemoveBranding: brandingCanBeRemoved }))
      }
      const downloadedOn = new Date().toISOString().slice(0, 10)
      downloadZip(files, `Invoices_${cleanInvoiceFileName(selectedBulkEntity.companyName)}_${downloadedOn}.zip`)
      showNotice(`${files.length} invoice PDFs downloaded in one ZIP folder.`)
    } catch (error) {
      showNotice(customerErrorMessage(error, "The invoice ZIP could not be created."), true)
    } finally {
      setBulkDownloadPending(false)
    }
  }

  const openInvoiceFilePicker = () => {
    const input = invoiceFileInput.current
    if (!input) return
    input.value = ""
    setBulkImportMessage("")
    setBulkImportHasError(false)
    setPreview([])
    setBulkNewCustomers([])
    setBulkRejections([])
    setBulkWarnings([])
    setBulkInvoicesSaved(false)
    input.click()
  }

  const importInvoiceFile = async (file: File) => {
    if (!bulkEntityName) {
      showNotice("Select the entity issuing these invoices before uploading the file.", true)
      return
    }
    setBulkImportPending(true)
    setBulkImportHasError(false)
    setBulkImportMessage(`Reading ${file.name}…`)
    setPreview([])
    setBulkNewCustomers([])
    setBulkRejections([])
    setBulkWarnings([])
    setBulkInvoicesSaved(false)
    try {
      const rows = await readSpreadsheet(file, { isoDates: true })
      if (!rows.length) {
        setBulkImportHasError(true)
        setBulkImportMessage("The first worksheet has no invoice rows. Use the downloaded ChanaX template and keep Invoice Upload as the first sheet.")
        return
      }
      const newCustomersByName = new Map<string, ImportCustomer>()
      const rejections: { row: number; reason: string }[] = []
      const importedRows: ImportInvoice[] = []
      const isGstEntity = selectedBulkEntity?.hasGstin ?? Boolean(selectedBulkEntity?.gstin)
      const issuedNumbers = existingInvoiceNumbers(invoices, bulkEntityName)
      const seenNumbers: SeenInvoiceNumbers = new Map()
      rows.forEach((row, index) => {
        const result = parseBulkInvoiceRow(row, index + 2, { entity: selectedBulkEntity, entityName: bulkEntityName, isGstEntity, savedCustomers: bulkCustomers })
        if (!result.ok) { rejections.push(result); return }
        const conflict = invoiceNumberConflict(result.invoice, index + 2, issuedNumbers, seenNumbers)
        if (conflict) { rejections.push({ row: index + 2, reason: conflict }); return }
        importedRows.push(result.invoice)
        const key = result.invoice.companyName.trim().toLowerCase()
        if (result.newCustomer && !newCustomersByName.has(key)) newCustomersByName.set(key, result.newCustomer)
      })
      const groupedInvoices = new Map<string, ImportInvoice>()
      importedRows.forEach((row) => {
        const key = `${row.sourceNumber}::${row.companyName.toLowerCase()}::${row.date}`
        const existing = groupedInvoices.get(key)
        if (!existing) {
          groupedInvoices.set(key, row)
          return
        }
        const combinedItems = [...(existing.lineItems || []), ...(row.lineItems || [])]
        const combinedTotals = calculateInvoiceTotals(combinedItems)
        const combinedTds = Math.max(existing.tdsAmount || 0, row.tdsAmount || 0)
        const combinedDeduction = Math.max(existing.otherDeduction || 0, row.otherDeduction || 0)
        groupedInvoices.set(key, {
          ...existing,
          description: combinedItems[0]?.description,
          hsnSac: combinedItems[0]?.hsnSac,
          taxableAmount: combinedTotals.taxableAmount,
          cgstAmount: combinedTotals.cgstAmount,
          sgstAmount: combinedTotals.sgstAmount,
          igstAmount: combinedTotals.igstAmount,
          amount: combinedTotals.amount,
          tdsAmount: combinedTds,
          otherDeduction: combinedDeduction,
          netReceivable: combinedTotals.amount - combinedTds - combinedDeduction,
          lineItems: combinedItems,
        })
      })
      const imported = [...groupedInvoices.values()]
      const invalidTaxInvoice = imported.find((invoice) => invoiceTaxError(invoice))
      if (invalidTaxInvoice) throw new Error(`Invoice ${invalidTaxInvoice.sourceNumber || ""}: ${invoiceTaxError(invalidTaxInvoice)}`)
      const rejectionSummary = rejections.slice(0, 5).map((item) => `Row ${item.row}: ${item.reason}.`).join(" ") + (rejections.length > 5 ? ` …and ${rejections.length - 5} more.` : "")
      if (!imported.length) {
        setBulkImportHasError(true)
        setBulkImportMessage(`No valid invoices were found in ${file.name}. ${rejectionSummary}`)
        return
      }
      const rejectedRows = rejections.length
      setBulkRejections(rejections)
      const warnings = [invoicePrefixWarning(imported.map((invoice) => invoice.sourceNumber || ""))]
      if (!isGstEntity && imported.some((invoice) => invoice.includesGst)) warnings.push(`${bulkEntityName} has no GSTIN saved in ChanaX, but these invoices charge GST. Add the GSTIN under Entities so it prints on the invoices.`)
      setBulkWarnings(warnings.filter(Boolean))
      setBulkNewCustomers([...newCustomersByName.values()])
      setPreview(imported)
      setBulkInvoicesSaved(false)
      setBulkImportMessage(`${imported.length} invoice${imported.length === 1 ? "" : "s"} loaded from ${file.name}.${rejectedRows ? ` ${rejectedRows} row${rejectedRows === 1 ? " was" : "s were"} skipped. ${rejectionSummary}` : ""} Review the preview below, then generate the invoices.`)
      showNotice("")
    } catch (error) {
      setBulkImportHasError(true)
      setBulkImportMessage(customerErrorMessage(error, "The workbook could not be read. Please upload an .xlsx, .xls, or .csv file."))
    } finally {
      setBulkImportPending(false)
    }
  }

  const downloadBulkWorkbook = async (mode: "existing" | "new") => {
    if (!bulkEntityName || !selectedBulkEntity) {
      showNotice("Select the entity issuing the invoices before downloading a template.", true)
      return
    }
    if (mode === "existing" && !bulkCustomers.length) {
      showNotice("This entity has no saved customers. Add customers first or choose the new-customer template.", true)
      return
    }
    const XLSX = await import("xlsx")

    const headers = [
      "Customer Name", "Billing Address", "GSTIN", "PAN", "Premises Address", "HSN/SAC",
      "Invoice Number", "Invoice Date", "Description", "Taxable Amount", "CGST Amount",
      "SGST Amount", "IGST Amount", "Invoice Total", "TDS Amount", "Other Deduction",
      "Net Receivable", "Status",
    ]
    const today = new Date().toISOString().slice(0, 10)
    const monthCode = today.slice(0, 7).replace("-", "")
    const sourceRows = mode === "existing"
      ? bulkCustomers.map((customer, index) => [
          customer.companyName,
          customer.billingAddress,
          customer.gstin,
          customer.pan,
          customer.premisesAddress,
          customer.hsnSac,
          `BULK-${monthCode}-${String(index + 1).padStart(3, "0")}`,
          today,
          "Services",
          null,
          null,
          null,
          null,
          { t: "n", v: 0, f: `SUM(J${index + 2}:M${index + 2})` },
          null,
          null,
          { t: "n", v: 0, f: `N${index + 2}-O${index + 2}-P${index + 2}` },
          "Draft",
        ])
      : Array.from({ length: 25 }, (_, index) => [
          null, null, null, null, null, null,
          `BULK-${monthCode}-${String(index + 1).padStart(3, "0")}`,
          today,
          "Services",
          null, null, null, null,
          { t: "n", v: 0, f: `SUM(J${index + 2}:M${index + 2})` },
          null,
          null,
          { t: "n", v: 0, f: `N${index + 2}-O${index + 2}-P${index + 2}` },
          "Draft",
        ])

    const worksheet = XLSX.utils.aoa_to_sheet([headers, ...sourceRows])
    worksheet["!cols"] = [
      { wch: 32 }, { wch: 36 }, { wch: 18 }, { wch: 14 }, { wch: 36 }, { wch: 12 },
      { wch: 22 }, { wch: 14 }, { wch: 28 }, { wch: 16 }, { wch: 14 }, { wch: 14 },
      { wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 12 },
    ]
    worksheet["!autofilter"] = { ref: `A1:R${sourceRows.length + 1}` }
    worksheet["!freeze"] = { xSplit: 1, ySplit: 1 }

    const instructions = XLSX.utils.aoa_to_sheet([
      ["ChanaX - Bulk Invoice Upload"],
      ["Selected entity", bulkEntityName],
      ["Template type", mode === "existing" ? "Existing customers" : "New customers"],
      [],
      ["Instructions"],
      ["1", mode === "existing"
        ? "Customer details are prefilled from this entity's customer list. Change them only when the saved details need correction."
        : "Enter the new customer's company name, address, GSTIN, PAN, and HSN/SAC before entering invoice amounts."],
      ["2", "Enter amounts in the blank amount columns. Invoice Total and Net Receivable contain formulas."],
      ["3", "Edit the generated invoice number, date, description, and status when required."],
      ["4", "Use either CGST + SGST or IGST for each invoice, not both. Enter tax as rupee amounts or as rates (2.5, 9%)."],
      ["5", "Repeat an invoice number on another row when one invoice needs multiple descriptions."],
      ["6", "B2C (retail) customers: only Customer Name, Invoice Number, Invoice Date and Invoice Total (or Taxable Amount) are needed. Leave GSTIN, PAN and addresses blank."],
      ["7", "B2B customers: fill GSTIN and Billing Address. PAN is taken from the GSTIN when left blank. HSN/SAC defaults to the entity's code."],
      ["8", "When only Invoice Total is given, ChanaX calculates the taxable amount from the GST rates or amounts."],
    ])
    instructions["!cols"] = [{ wch: 18 }, { wch: 110 }]

    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, "Invoice Upload")
    XLSX.utils.book_append_sheet(workbook, instructions, "Instructions")
    const bytes = XLSX.write(workbook, { bookType: "xlsx", type: "array" })
    const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    const safeEntityName = bulkEntityName.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase()
    link.href = url
    link.download = `chanax-${safeEntityName}-${mode}-customers.xlsx`
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    setShowDownloadChoices(false)
    showNotice(`Excel template downloaded for ${bulkEntityName}.`)
  }

  const importCustomerFile = async (file: File) => {
    if (!customerEntityId) {
      showNotice("Select the entity that owns this customer list before importing customers.", true)
      return
    }
    try {
      const rows = await readSpreadsheet(file)
      // GSTIN is optional: customers without one are B2C. With a GSTIN, a billing address is required.
      const imported = rows.map((row) => {
        const gstin = pickCell(row, "GSTIN").toUpperCase()
        const pan = pickCell(row, "PAN").toUpperCase() || (gstinPattern.test(gstin) ? gstin.slice(2, 12) : "")
        const hsnSac = pickCell(row, "HSN/SAC", "HSN SAC")
        const billingAddress = pickCell(row, "Billing Address")
        return {
          entityId: customerEntityId,
          companyName: pickCell(row, "Company / Customer Name", "Company Name", "Customer Name", "Name"),
          billingAddress,
          gstin,
          pan,
          hasGstin: Boolean(gstin),
          premisesAddress: pickCell(row, "Premises Address") || billingAddress,
          hsnSac,
          valid: (!gstin || gstinPattern.test(gstin) && Boolean(billingAddress)) && (!pan || panPattern.test(pan)) && (!gstin || !pan || gstin.slice(2, 12) === pan) && (!hsnSac || hsnSacPattern.test(hsnSac)),
        }
      }).filter((row) => row.companyName && row.valid)
        .map(({ valid: _valid, ...customer }) => customer)
      if (!imported.length) {
        showNotice("No valid customers found. Each row needs a company or customer name; rows with a GSTIN also need a billing address. Check GSTIN, PAN and HSN/SAC formats.", true)
        return
      }
      setCustomerPreview(imported)
      showNotice("")
    } catch (error) {
      showNotice(customerErrorMessage(error, "The customer spreadsheet could not be read."), true)
    }
  }

  const openNewCustomer = () => {
    setManualCustomer(emptyManualCustomer())
    setManualCustomerError("")
    setShowManualCustomer(true)
    window.setTimeout(() => document.getElementById("manual-customer-name")?.focus(), 0)
  }

  const updateManualCustomer = (field: keyof ManualCustomer, value: string) => {
    setManualCustomer((customer) => ({ ...customer, [field]: value }))
    setManualCustomerError("")
  }

  const saveManualCustomer = async () => {
    if (!customerEntityId) {
      setManualCustomerError("Select the entity that owns this customer.")
      return
    }
    const customer = {
      ...manualCustomer,
      companyName: manualCustomer.companyName.trim(),
      billingAddress: manualCustomer.billingAddress.trim(),
      premisesAddress: manualCustomer.premisesAddress.trim(),
      gstin: manualCustomer.gstin.trim().toUpperCase(),
      pan: manualCustomer.pan.trim().toUpperCase(),
      hsnSac: manualCustomer.hsnSac.trim(),
    }
    // GSTIN is optional (B2C customers). With a GSTIN, the billing address is required and PAN comes from it.
    if (!customer.companyName) {
      setManualCustomerError("Enter the company or customer name.")
      return
    }
    if (customer.gstin && !gstinPattern.test(customer.gstin)) {
      setManualCustomerError("Enter a valid 15-character GSTIN, or leave it blank.")
      return
    }
    if (customer.gstin && !customer.billingAddress) {
      setManualCustomerError("Enter the billing address for a customer with a GSTIN.")
      return
    }
    if (!customer.pan && customer.gstin) customer.pan = customer.gstin.slice(2, 12)
    if (!customer.premisesAddress) customer.premisesAddress = customer.billingAddress
    if (customer.pan && !panPattern.test(customer.pan)) {
      setManualCustomerError("Enter a valid 10-character PAN, or leave it blank.")
      return
    }
    if (customer.gstin && customer.pan && customer.gstin.slice(2, 12) !== customer.pan) {
      setManualCustomerError("The PAN does not match the PAN embedded in the GSTIN.")
      return
    }
    if (customer.hsnSac && !hsnSacPattern.test(customer.hsnSac)) {
      setManualCustomerError("HSN/SAC must contain 4, 6, or 8 digits.")
      return
    }
    if (visibleCustomers.some((savedCustomer) =>
      savedCustomer.companyName.trim().toLowerCase() === customer.companyName.toLowerCase()
      || Boolean(customer.gstin && savedCustomer.gstin === customer.gstin)
    )) {
      setManualCustomerError("This customer name or GSTIN already exists for the selected entity.")
      return
    }
    try {
      await addCustomers([{ ...customer, hasGstin: Boolean(customer.gstin), entityId: customerEntityId }])
      setManualCustomer(emptyManualCustomer())
      setManualCustomerError("")
      setShowManualCustomer(false)
      if (!customersOnly) { setCompanyName(customer.companyName); setDraftFormError("") }
      showNotice(`${customer.companyName} was added to the selected entity's customer list.`)
    } catch (error) {
      setManualCustomerError(customerErrorMessage(error, "The customer could not be saved."))
    }
  }

  const manualCustomerForm = () => (
            <div className="space-y-4 rounded-lg border bg-muted/20 p-4">
              <div>
                <h3 className="font-medium">Add customer manually</h3>
                <p className="text-sm text-muted-foreground">Saved to {companies.find((company) => company.id === customerEntityId)?.companyName || "this entity"}'s customer list, so it appears in Customers, invoices and quotations.</p>
              </div>
              <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="manual-customer-name">Company / customer name</Label>
                  <Input id="manual-customer-name" value={manualCustomer.companyName} onChange={(event) => updateManualCustomer("companyName", event.target.value)} placeholder="ABC Private Limited or Ravi Kumar" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="manual-customer-gstin">GSTIN (optional)</Label>
                  <div className="flex gap-2">
                    <Input id="manual-customer-gstin" value={manualCustomer.gstin} onChange={(event) => updateManualCustomer("gstin", event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} maxLength={15} placeholder="36ABCDE1234F1Z5" className="font-mono uppercase" />
                    <Button type="button" variant="outline" disabled={manualCustomerVerifying || manualCustomer.gstin.length !== 15} onClick={() => void verifyManualCustomerGstin()}>
                      {manualCustomerVerifying ? <LoaderCircle className="animate-spin" /> : "Verify"}
                    </Button>
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="manual-customer-pan">PAN (optional)</Label>
                  <Input id="manual-customer-pan" value={manualCustomer.pan} onChange={(event) => updateManualCustomer("pan", event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} maxLength={10} placeholder="ABCDE1234F" className="font-mono uppercase" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="manual-customer-hsn">Default HSN/SAC (optional)</Label>
                  <Input id="manual-customer-hsn" value={manualCustomer.hsnSac} onChange={(event) => updateManualCustomer("hsnSac", event.target.value.replace(/\D/g, ""))} inputMode="numeric" maxLength={8} placeholder="998222" />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="manual-customer-billing-address">Billing address{manualCustomer.gstin ? "" : " (optional)"}</Label>
                  <Input id="manual-customer-billing-address" value={manualCustomer.billingAddress} onChange={(event) => updateManualCustomer("billingAddress", event.target.value)} placeholder="Billing address shown on the invoice" />
                </div>
                <div className="space-y-2 md:col-span-2 lg:col-span-3">
                  <Label htmlFor="manual-customer-premises-address">Premises address (optional)</Label>
                  <Input id="manual-customer-premises-address" value={manualCustomer.premisesAddress} onChange={(event) => updateManualCustomer("premisesAddress", event.target.value)} placeholder="Registered or principal place of business" />
                </div>
              </div>
              {manualCustomerError && <p role="alert" className="text-sm font-medium text-destructive">{manualCustomerError}</p>}
              <div className="flex justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    setShowManualCustomer(false)
                    setManualCustomer(emptyManualCustomer())
                    setManualCustomerError("")
                  }}
                >
                  Cancel
                </Button>
                <Button onClick={() => void saveManualCustomer()}>{customersOnly ? "Save customer" : "Save and select"}</Button>
              </div>
            </div>
  )

  return (
    <div className="space-y-7">
      {customersOnly && canManage ? <input ref={customerFileInput} type="file" className="hidden" accept=".xlsx,.xls,.csv" onChange={(event) => { const file = event.target.files?.[0]; if (file) void importCustomerFile(file); event.target.value = "" }} /> : null}
      <PageHeader
        eyebrow={customersOnly ? "Master data" : "Documents"}
        title={customersOnly ? "Customers" : isQuotation ? "Quotations" : "Invoices"}
        description={customersOnly ? `Customers for ${workingEntity?.companyName || "the selected entity"}. Change the working entity from the navbar.` : isQuotation ? "Prepare a quotation before a sale, then convert an accepted quotation into a final invoice." : "Create invoices individually or import a monthly invoice batch. Manage customer records on the Customers page."}
        actions={canManage && !customersOnly && !isQuotation ? (
          <>
            <input
              ref={customerFileInput}
              className="hidden"
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) void importCustomerFile(file)
                event.target.value = ""
              }}
            />
            <input
              ref={invoiceFileInput}
              className="hidden"
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={(event) => {
                const input = event.currentTarget
                const file = input.files?.[0]
                if (!file) return
                void importInvoiceFile(file).finally(() => {
                  input.value = ""
                })
              }}
            />
          </>
        ) : null}
      />

      {canManage && !customersOnly ? (
        <div className="flex justify-center">
          <Button
            size="lg"
            className="h-14 w-full max-w-xl gap-3 rounded-xl px-6 text-base font-semibold shadow-md ring-4 ring-primary/10 hover:shadow-lg"
            disabled={!workingEntity}
            aria-expanded={showForm}
            onClick={() => { if (isQuotation && !showForm && !paymentDetails) setPaymentDetails(templatePaymentDetails(workingEntity?.id)); if (!showForm && !individualCustomers.length) openNewCustomer(); setShowForm((value) => !value) }}
          >
            <Plus className="size-5" />New {docWord}
          </Button>
        </div>
      ) : null}

      {isQuotation ? <div className="rounded-xl border border-blue-300 bg-blue-50 p-4 text-sm text-blue-950 dark:border-blue-700 dark:bg-blue-950/40 dark:text-blue-100"><p className="font-semibold">A quotation is not a sales or tax invoice.</p><p className="mt-1">It is clearly marked as a quotation in the preview and PDF, carries your payment details, and can be converted into an invoice from the register below.</p></div> : null}

      {!customersOnly && invoiceAllowance ? <p className={`rounded-lg border p-3 text-sm ${invoiceAllowance.remaining === 0 ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200" : "bg-muted/40 text-muted-foreground"}`}><strong className="text-foreground">Credits:</strong> {invoiceAllowance.remaining} remaining for invoices, quotations and payslips. {invoiceAllowance.gstStatus === "verified" ? "GSTIN verified." : invoiceAllowance.gstStatus === "provisional" ? "GSTIN verification pending; verification unlocks additional free credits." : "Non-GST workspace."}</p> : null}

      {!canManage ? <p className="rounded-lg border bg-muted/40 p-3 text-sm text-muted-foreground">You have view-only access. Adding, importing or deleting records requires invoice management permission.</p> : null}

      {notice && <p role={noticeIsError ? "alert" : "status"} className={noticeIsError ? "rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm font-medium text-destructive" : "rounded-lg bg-muted p-3 text-sm text-muted-foreground"}>{notice}</p>}
      {!companies.length && <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Create at least one managed Entity. The selected entity will be the invoice issuer.</p>}
      {!customersOnly && !individualCustomers.length && !showForm ? <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No customers saved for this entity yet. Click New {docWord} and add the customer there, or add several on the <a className="underline" href={appPath("/customers")}>Customers page</a>.</p> : null}

      {!customersOnly && showForm && canManage && (
        <Card>
          <CardHeader><CardTitle>{isQuotation ? (editingInvoiceId ? "Edit draft quotation" : "Create quotation") : editingInvoiceId ? "Edit draft invoice" : correctionSource ? `Replace invoice ${correctionSource.invoiceNumber}` : sourceProforma ? "Convert quotation to invoice" : "Create individual invoice"}</CardTitle><CardDescription>{isQuotation ? (editingInvoiceId ? "Update this draft in place. Its quotation number remains unchanged and no additional credit is used." : "Same as an invoice: add multiple descriptions, choose GST and review the totals. One credit is used when the quotation is saved.") : editingInvoiceId ? "Update this draft in place. Its invoice number remains unchanged and no additional credit is used." : correctionSource ? "Review the corrected details carefully. Saving creates the next invoice number and permanently links it to the cancelled original." : sourceProforma ? "Review and edit the quotation details before creating the final sales invoice." : "Add multiple descriptions and review the totals before saving. The complete document preview becomes available after generation."}</CardDescription></CardHeader>
          <CardContent className="space-y-6" onKeyDown={moveToNextInvoiceField}>
            {sourceProforma ? <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200"><strong>Source quotation: {sourceProforma.number}</strong><p className="mt-1">The quotation remains saved. Previewing uses no credit. One credit is used only when this invoice is saved.</p></div> : null}
            {correctionSource ? <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"><strong>Correction of {correctionSource.invoiceNumber}</strong><p className="mt-1">Original reason: {correctionSource.reason}</p><p className="mt-1">The original is not changed until this replacement is saved. One credit is used for the new invoice.</p></div> : null}
            <div className={`grid gap-4 ${isQuotation ? "md:grid-cols-4" : "md:grid-cols-3"}`}>
              <div className="space-y-2">
                <Label htmlFor="invoice-entity">Issuing entity</Label>
                <Input id="invoice-entity" value={entityName} readOnly aria-label="Issuing entity" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="invoice-company">Client company</Label>
                <select id="invoice-company" value={companyName} onChange={(event) => { if (event.target.value === NEW_CUSTOMER) { openNewCustomer(); return } setCompanyName(event.target.value); setDraftFormError("") }} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
                  <option value="">Select company</option>
                  {individualCustomers.map((customer) => <option key={customer.id}>{customer.companyName}</option>)}
                  {canManage && customerEntityId ? <option value={NEW_CUSTOMER}>+ Add new customer…</option> : null}
                </select>
                {canManage && customerEntityId && !showManualCustomer ? <button type="button" className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-2 hover:underline" onClick={openNewCustomer}><Plus className="size-3" />Add new customer</button> : null}
                {entityName && !individualCustomers.length && !showManualCustomer && <p className="text-xs text-destructive">This entity has no saved customers yet. Add one above.</p>}
              </div>
              <div className="space-y-2"><Label htmlFor="invoice-date">{docLabel} date</Label><Input id="invoice-date" type="date" value={date} onChange={(event) => { setDate(event.target.value); setDraftFormError("") }} /></div>
              {isQuotation ? <div className="space-y-2"><Label htmlFor="quotation-valid-until">Valid until</Label><Input id="quotation-valid-until" type="date" min={date} value={validUntil} onChange={(event) => { setValidUntil(event.target.value); setDraftFormError("") }} /></div> : null}
            </div>
            {canManage && showManualCustomer && customerEntityId ? manualCustomerForm() : null}

            <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={includesGst} onChange={(event) => changeIncludesGst(event.target.checked)} />
                <span><span className="font-medium">Include GST amounts</span><span className="mt-1 block text-xs text-muted-foreground">{isQuotation ? "Turn off to quote without GST. Converting the quotation keeps this choice on the invoice." : "Use CGST/SGST or IGST calculations even if this entity has not provided a GSTIN. The GSTIN will remain blank on the invoice."}</span></span>
              </label>
              {isGstInvoice ? <div className="space-y-2">
              <Label htmlFor="invoice-tax-mode">Tax type for the entire {docWord}</Label>
              <select id="invoice-tax-mode" className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm md:max-w-sm" value={taxMode} onChange={(event) => changeInvoiceTaxMode(event.target.value as GstTaxMode)}>
                <option value="split">CGST + SGST</option><option value="igst">IGST</option>
              </select>
              <p className="text-xs text-muted-foreground">All lines use this tax type. Each line can have its own GST percentage. Switching recalculates all lines and keeps the taxable amount or inclusive total you entered.</p>
              {invoiceTaxError({ gstTaxMode: taxMode, lineItems: parsedLineItems }) ? <div className="space-y-2"><p role="alert" className="text-sm text-destructive">This draft contains a different or mixed tax type. Review your choice and apply it to every line.</p><Button type="button" variant="outline" size="sm" onClick={() => changeInvoiceTaxMode(taxMode)}>Apply selected tax type to all lines</Button></div> : null}
              </div> : null}
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-medium">{docLabel} descriptions</h3>
                  <p className="text-xs text-muted-foreground">{isGstInvoice ? "Choose 0%, 5%, 12%, 18% or 28% GST. Quantity × unit price gives the taxable amount. You can also enter the line taxable amount or inclusive total to calculate the other values automatically." : "Enter quantity and unit price, or the line amount. HSN/SAC is optional for this non-GST invoice."}</p>
                </div>
                <Button type="button" variant="outline" size="sm" onClick={() => setLineItems((items) => [...items, newDraftLine(selectedEntityHsnCodes[0] || "")])}><Plus />Add description</Button>
              </div>
              <div className="overflow-x-auto rounded-lg border">
                <div className={isGstInvoice ? "min-w-[1360px]" : "min-w-[850px]"}>
                  <div className={`grid gap-2 bg-muted/60 px-3 py-2 text-xs font-medium text-muted-foreground ${isGstInvoice ? "grid-cols-[2fr_100px_90px_120px_repeat(5,120px)_44px]" : "grid-cols-[2fr_120px_90px_120px_160px_44px]"}`}>
                    <span>Description</span><span>HSN/SAC</span><span>Quantity</span><span>Unit price (₹)</span><span>{isGstInvoice ? "Taxable amount" : "Line amount"}</span>{isGstInvoice ? <><span>CGST %</span><span>SGST %</span><span>IGST %</span><span>Total amount</span></> : null}<span />
                  </div>
                  {lineItems.map((item, index) => (
                    <div key={item.id} className={`grid gap-2 border-t p-3 ${isGstInvoice ? "grid-cols-[2fr_100px_90px_120px_repeat(5,120px)_44px]" : "grid-cols-[2fr_120px_90px_120px_160px_44px]"}`}>
                      <Input aria-label={`Description ${index + 1}`} value={item.description} onChange={(event) => updateLineItem(item.id, "description", event.target.value)} placeholder="Service or item description" />
                      {selectedEntityHsnCodes.length ? <select aria-label={`HSN/SAC ${index + 1}`} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm" value={item.hsnSac} onChange={(event) => updateLineItem(item.id, "hsnSac", event.target.value)}><option value="">Select code</option>{selectedEntityHsnCodes.map((code) => <option key={code} value={code}>{code}</option>)}</select> : <Input aria-label={`HSN/SAC ${index + 1}`} inputMode="numeric" maxLength={8} value={item.hsnSac} onChange={(event) => updateLineItem(item.id, "hsnSac", event.target.value.replace(/\D/g, ""))} placeholder="998222" />}
                      <Input aria-label={`Quantity ${index + 1}`} type="number" min="0.000001" step="any" value={item.quantity} onChange={(event) => updateLineItem(item.id, "quantity", event.target.value)} placeholder="1" />
                      <Input aria-label={`Unit price ${index + 1}`} type="number" min="0" step="any" value={item.unitPrice} onChange={(event) => updateLineItem(item.id, "unitPrice", event.target.value)} placeholder="0.00" />
                      <Input aria-label={`Taxable amount ${index + 1}`} type="number" min="0" step="0.01" value={item.taxableAmount} onChange={(event) => updateLineItem(item.id, "taxableAmount", event.target.value)} placeholder="0.00" />
                      {isGstInvoice ? <><div><Input aria-label={`CGST percentage ${index + 1}`} disabled={taxMode !== "split"} type="number" min="0" max="50" step="0.01" value={item.cgstRate} onChange={(event) => updateLineItem(item.id, "cgstRate", event.target.value)} placeholder="CGST %" /><p className="mt-1 text-right text-[11px] text-muted-foreground">₹{(Number(item.cgstAmount) || 0).toLocaleString("en-IN")}</p></div>
                      <div><Input aria-label={`SGST percentage ${index + 1}`} disabled={taxMode !== "split"} type="number" min="0" max="50" step="0.01" value={item.sgstRate} onChange={(event) => updateLineItem(item.id, "sgstRate", event.target.value)} placeholder="SGST %" /><p className="mt-1 text-right text-[11px] text-muted-foreground">₹{(Number(item.sgstAmount) || 0).toLocaleString("en-IN")}</p></div>
                      <div><Input aria-label={`IGST percentage ${index + 1}`} disabled={taxMode !== "igst"} type="number" min="0" max="100" step="0.01" value={item.igstRate} onChange={(event) => updateLineItem(item.id, "igstRate", event.target.value)} placeholder="IGST %" /><p className="mt-1 text-right text-[11px] text-muted-foreground">₹{(Number(item.igstAmount) || 0).toLocaleString("en-IN")}</p></div>
                      <Input aria-label={`Total amount ${index + 1}`} type="number" min="0" step="0.01" value={item.totalAmount} onChange={(event) => updateLineItem(item.id, "totalAmount", event.target.value)} placeholder="0.00" /></> : null}
                      <Button type="button" size="icon" variant="ghost" disabled={lineItems.length === 1} aria-label={`Remove description ${index + 1}`} onClick={() => setLineItems((items) => items.filter((line) => line.id !== item.id))}><Trash2 /></Button>
                      {isGstInvoice ? <div className="col-span-full flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Label htmlFor={`line-gst-${item.id}`} className="text-xs">Default GST:</Label>
                        <select id={`line-gst-${item.id}`} aria-label={`GST rate ${index + 1}`} className="h-9 rounded-md border border-input bg-background px-3 text-sm" value={roundMoney(Number(item.igstRate) || Number(item.cgstRate) + Number(item.sgstRate))} onChange={(event) => applyGstRateOption(item.id, Number(event.target.value))}>
                          {gstRateOptions.map((rate) => <option key={rate} value={rate}>{rate}%</option>)}
                          {!gstRateOptions.some(rate => rate === roundMoney(Number(item.igstRate) || Number(item.cgstRate) + Number(item.sgstRate))) ? <option value={roundMoney(Number(item.igstRate) || Number(item.cgstRate) + Number(item.sgstRate))}>Custom: {roundMoney(Number(item.igstRate) || Number(item.cgstRate) + Number(item.sgstRate))}%</option> : null}
                        </select>
                        <span>{taxMode === "igst" ? `Applies as IGST on this ${docWord}.` : "Splits equally as CGST + SGST."}</span>
                      </div> : null}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid gap-5 rounded-lg bg-muted/40 p-4 md:grid-cols-[1fr_1fr_1.2fr]">
              <div className="space-y-2"><Label htmlFor="invoice-tds">TDS deduction (₹)</Label><Input id="invoice-tds" type="number" min="0" step="0.01" value={tdsAmount} onChange={(event) => setTdsAmount(event.target.value)} placeholder="0.00" /></div>
              <div className="space-y-2"><Label htmlFor="invoice-other-deduction">Other deduction (₹)</Label><Input id="invoice-other-deduction" type="number" min="0" step="0.01" value={otherDeduction} onChange={(event) => setOtherDeduction(event.target.value)} placeholder="0.00" /></div>
              <div className="space-y-1 text-sm md:text-right">
                <p className="text-muted-foreground">Taxable: ₹{draftTotals.taxableAmount.toLocaleString("en-IN")}</p>
                {isGstInvoice ? <p className="text-muted-foreground">Tax: ₹{(draftTotals.cgstAmount + draftTotals.sgstAmount + draftTotals.igstAmount).toLocaleString("en-IN")}</p> : null}
                <p className="text-lg font-semibold">{docLabel} total: ₹{draftTotals.amount.toLocaleString("en-IN")}</p>
                <p className="font-medium">Net receivable: ₹{Math.max(0, draftTotals.amount - (Number(tdsAmount) || 0) - (Number(otherDeduction) || 0)).toLocaleString("en-IN")}</p>
              </div>
            </div>

            {isQuotation ? <div className="space-y-2" data-enter-navigation="off">
              <Label htmlFor="quotation-payment-details">Payment details (printed on the quotation)</Label>
              <textarea id="quotation-payment-details" rows={4} className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm" value={paymentDetails} onChange={(event) => setPaymentDetails(event.target.value)} placeholder={"Bank: Example Bank\nA/C: 1234567890\nIFSC: EXMP0000123\nUPI: business@upi"} />
              <p className="text-xs text-muted-foreground">Filled from your template settings. Edit here for this quotation only; the UPI QR code from the template is added when it is switched on there.</p>
            </div> : null}

            {draftFormError ? <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm font-medium text-destructive">{draftFormError}</p> : null}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={status === "Generated"} disabled={Boolean(correctionSource)} onChange={(event) => setStatus(event.target.checked ? "Generated" : "Draft")} /> {correctionSource ? "Replacement will be generated" : "Mark as generated"}</label>
              <div className="flex gap-2"><Button variant="outline" onClick={resetForm} disabled={invoiceSaving}>Cancel</Button><Button variant="outline" onClick={viewDraft} disabled={invoiceSaving}><Eye />Review preview policy</Button><Button onClick={() => void save()} disabled={invoiceSaving}>{invoiceSaving ? <><LoaderCircle className="animate-spin" />Saving…</> : editingInvoiceId ? "Save changes" : correctionSource ? "Create replacement invoice" : `Save ${docWord}`}</Button></div>
            </div>
          </CardContent>
        </Card>
      )}

      {customersOnly && canManage && customerPreview.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Invoice customer import preview</CardTitle>
            <CardDescription>
              {customerPreview.length} customers ready for {companies.find((company) => company.id === customerEntityId)?.companyName || "the selected entity"}. Headings: Company / Customer Name, Billing Address, GSTIN, PAN, Premises Address, HSN/SAC. Only the name is required; rows with a GSTIN also need a billing address.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow><TableHead>Company / customer name</TableHead><TableHead>GSTIN</TableHead><TableHead>PAN</TableHead><TableHead>HSN/SAC</TableHead></TableRow></TableHeader>
              <TableBody>{customerPreview.slice(0, 10).map((customer, index) => <TableRow key={`${customer.gstin}-${index}`}><TableCell>{customer.companyName}</TableCell><TableCell className="font-mono text-xs">{customer.gstin}</TableCell><TableCell className="font-mono text-xs">{customer.pan || "Auto-derived"}</TableCell><TableCell>{customer.hsnSac || "—"}</TableCell></TableRow>)}</TableBody>
            </Table>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setCustomerPreview([])}>Cancel</Button>
              <Button onClick={async () => {
                const count = customerPreview.length
                try {
                  await addCustomers(customerPreview)
                  setCustomerPreview([])
                  showNotice(`${count} invoice customers imported successfully.`)
                } catch (error) {
                  showNotice(customerErrorMessage(error, "The invoice customers could not be imported."), true)
                }
              }}>Import {customerPreview.length} customers</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {customersOnly && <Card>
        <CardHeader>
          <CardTitle>Customers List</CardTitle>
          <CardDescription>Customers belonging to the entity selected in your navbar.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex flex-wrap items-end gap-3">
            <p className="mr-auto text-sm font-medium">Entity: {workingEntity?.companyName || "Select an entity from the navbar"}</p>
            {canManage ? <Button
              disabled={!customerEntityId}
              onClick={() => {
                setShowManualCustomer((visible) => !visible)
                setManualCustomerError("")
              }}
            >
              <Plus />Add customer manually
            </Button> : null}
            {canManage ? <Button variant="outline" disabled={!customerEntityId} onClick={() => customerFileInput.current?.click()}><Upload />Import customers for entity</Button> : null}
          </div>
          {canManage && showManualCustomer && customerEntityId ? manualCustomerForm() : null}
          {customerEntityId && <p className="text-sm text-muted-foreground">{visibleCustomers.length} customer{visibleCustomers.length === 1 ? "" : "s"} saved for {companies.find((company) => company.id === customerEntityId)?.companyName}.</p>}
          <Table>
            <TableHeader><TableRow><TableHead>Company / customer name</TableHead><TableHead>GSTIN</TableHead><TableHead className="hidden md:table-cell">PAN</TableHead><TableHead className="hidden lg:table-cell">Billing address</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
            <TableBody>
              {visibleCustomers.length ? visibleCustomers.map((customer) => (
                <TableRow key={customer.id}>
                  <TableCell className="font-medium"><span className="inline-flex items-center gap-2">{customer.favorite ? <Star className="size-4 fill-current text-amber-500" aria-label="Favourite customer" /> : null}{customer.companyName}</span></TableCell>
                  <TableCell className="font-mono text-xs">{customer.gstin || "—"}</TableCell>
                  <TableCell className="hidden font-mono text-xs md:table-cell">{customer.pan || "—"}</TableCell>
                  <TableCell className="hidden max-w-72 truncate lg:table-cell">{customer.billingAddress || "—"}</TableCell>
                  <TableCell className="text-right">
                    {!canManage ? <span className="text-xs text-muted-foreground">View only</span> : pendingCustomerDelete === customer.id ? (
                      <div className="flex justify-end gap-1"><Button size="sm" variant="ghost" onClick={() => setPendingCustomerDelete(null)}>Cancel</Button><Button size="sm" variant="destructive" onClick={async () => { try { await deleteCustomer(customer.id); setPendingCustomerDelete(null); showNotice(`${customer.companyName} was removed from the invoice customer list.`) } catch (error) { showNotice(customerErrorMessage(error, "The customer could not be deleted."), true) } }}>Confirm delete</Button></div>
                    ) : (
                      <div className="flex justify-end gap-1">
                        <Button size="icon" variant="ghost" aria-label={`${customer.favorite ? "Remove" : "Add"} ${customer.companyName} ${customer.favorite ? "from" : "to"} favourites`} title={customer.favorite ? "Remove from favourites" : "Add to favourites"} onClick={async () => { try { await updateCustomer(customer.id, { favorite: !customer.favorite }); showNotice(`${customer.companyName} ${customer.favorite ? "removed from" : "added to"} favourites.`) } catch (error) { showNotice(customerErrorMessage(error, "The favourite could not be updated."), true) } }}><Star className={customer.favorite ? "fill-current text-amber-500" : ""} /></Button>
                        <Button size="icon" variant="ghost" aria-label={`Delete invoice customer ${customer.companyName}`} onClick={() => setPendingCustomerDelete(customer.id)}><Trash2 /></Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              )) : <TableRow><TableCell colSpan={5} className="h-32 whitespace-normal text-center text-muted-foreground">{customerEntityId ? "No customers are saved for this entity. Add one manually or import the customer list." : "Select an entity to view its customer list."}</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent>
      </Card>}

      {!customersOnly && <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>{docLabel} register</CardTitle>
              <CardDescription>
                {hasInvoiceFilters
                  ? `${filteredInvoices.length} ${docWord}s match your filters for this entity.`
                  : filteredInvoices.length > 5 && !showAllInvoices
                  ? `Showing the latest 5 of ${filteredInvoices.length} ${docWord}s.`
                  : `${filteredInvoices.length} ${docWord}${filteredInvoices.length === 1 ? "" : "s"} maintained for this entity.`}
              </CardDescription>
            </div>
            {filteredInvoices.length > 5 && (
              <Button variant="outline" size="sm" onClick={() => setShowAllInvoices((showAll) => !showAll)}>
                {showAllInvoices ? "Show latest 5" : `Show all ${filteredInvoices.length}`}
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 rounded-lg border bg-muted/20 p-3 md:grid-cols-2 xl:grid-cols-[minmax(220px,1.3fr)_180px_170px_150px_150px_auto]">
            <div className="space-y-2">
              <Label htmlFor="invoice-register-search">{docLabel}, customer or entity</Label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="invoice-register-search"
                  value={invoiceSearch}
                  onChange={(event) => { setInvoiceSearch(event.target.value); setShowAllInvoices(false) }}
                  placeholder={`Search by name or ${docWord} number`}
                  className="pl-9"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="invoice-register-entity">Entity</Label>
              <Input id="invoice-register-entity" value={workingEntity?.companyName || "No entity selected"} readOnly />
            </div>
            <div className="space-y-2">
              <Label htmlFor="invoice-register-date">{docLabel} date</Label>
              <Input id="invoice-register-date" type="date" value={invoiceDateFilter} onChange={(event) => { setInvoiceDateFilter(event.target.value); setShowAllInvoices(false) }} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="invoice-register-min">Minimum amount</Label>
              <Input id="invoice-register-min" type="number" min="0" step="0.01" value={invoiceAmountMin} onChange={(event) => { setInvoiceAmountMin(event.target.value); setShowAllInvoices(false) }} placeholder="₹0" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="invoice-register-max">Maximum amount</Label>
              <Input id="invoice-register-max" type="number" min="0" step="0.01" value={invoiceAmountMax} onChange={(event) => { setInvoiceAmountMax(event.target.value); setShowAllInvoices(false) }} placeholder="Any amount" />
            </div>
            <Button variant="outline" className="self-end" disabled={!hasInvoiceFilters} onClick={clearInvoiceFilters}><X />Clear</Button>
          </div>
          <Table>
            <TableHeader><TableRow><TableHead>{docLabel}</TableHead><TableHead>Entity</TableHead><TableHead>Customer</TableHead><TableHead>Date</TableHead>{isQuotation ? <TableHead>Valid until</TableHead> : null}<TableHead>Amount</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
            <TableBody>
              {visibleInvoices.length ? visibleInvoices.map((invoice) => (
                <TableRow key={invoice.id}>
                  <TableCell><p className="font-medium">{invoice.sourceNumber || invoice.number}</p>{invoice.sourceProformaNumber ? <p className="text-xs text-muted-foreground">From quotation {invoice.sourceProformaNumber}</p> : null}{invoice.correctsInvoiceNumber ? <p className="text-xs text-amber-700 dark:text-amber-300">Replaces {invoice.correctsInvoiceNumber}</p> : null}{invoice.correction?.replacementInvoiceNumber ? <p className="text-xs text-amber-700 dark:text-amber-300">Replaced by {invoice.correction.replacementInvoiceNumber}</p> : null}</TableCell><TableCell>{invoice.entityName || "—"}</TableCell><TableCell>{invoice.companyName}</TableCell><TableCell>{invoice.date}</TableCell>{isQuotation ? <TableCell>{invoice.validUntil || "—"}</TableCell> : null}<TableCell>₹{invoice.amount.toLocaleString("en-IN")}</TableCell><TableCell><div className="space-y-1"><Badge variant={invoice.status === "Cancelled" ? "destructive" : invoice.status === "Draft" ? "secondary" : "outline"}>{invoice.convertedInvoiceId ? "Converted" : invoice.status}</Badge>{invoice.convertedInvoiceId ? <p className="text-xs text-muted-foreground">{invoice.convertedInvoiceNumber ? `Invoice ${invoice.convertedInvoiceNumber}` : "Invoice created"}</p> : null}{invoice.correction ? <p className="max-w-40 text-xs text-muted-foreground" title={invoice.correction.reason}>{correctionLabels[invoice.correction.method]}{invoice.correction.referenceNumber ? ` · ${invoice.correction.referenceNumber}` : ""}</p> : null}</div></TableCell>
                  <TableCell className="text-right">
                    {pendingDelete === invoice.id && canManage ? (
                      <div className="flex flex-wrap items-center justify-end gap-1">{!isQuotation && invoice.status === "Generated" ? <p className="w-full text-right text-xs text-muted-foreground">Leaves a gap in invoice numbers. The credit used is not refunded.</p> : null}<Button size="sm" variant="ghost" onClick={() => setPendingDelete(null)}>Cancel</Button><Button size="sm" variant="destructive" onClick={async () => { try { await (isQuotation ? deleteProforma(invoice.id) : deleteInvoice(invoice.id)); setPendingDelete(null); showNotice(`${invoice.number} was deleted.`) } catch (error) { showNotice(customerErrorMessage(error, `The ${docWord} could not be deleted.`), true) } }}>Confirm delete</Button></div>
                    ) : (
                      <div className="flex justify-end gap-1">
                        <Button size="icon" variant="ghost" aria-label={`Preview ${invoice.sourceNumber || invoice.number}`} title={`Preview ${docWord}`} onClick={() => setPdfPreview(invoice)}><Eye /></Button>
                        <Button size="icon" variant="ghost" aria-label={`Download ${invoice.sourceNumber || invoice.number} as PDF`} title="Download PDF" onClick={() => void downloadPdf(invoice)}><Download /></Button>
                        {invoice.status === "Draft" || invoice.status === "Generated" ? <Button size="icon" variant="ghost" aria-label={`Share ${invoice.sourceNumber || invoice.number}`} title={`Share ${docWord}`} onClick={() => setShareTarget(invoice)}><Share2 /></Button> : null}
                        {canManage && invoice.status === "Draft" ? <Button size="icon" variant="ghost" aria-label={`Edit ${invoice.sourceNumber || invoice.number}`} title="Edit draft" onClick={() => editDraftInvoice(invoice)}><FilePenLine /></Button> : null}
                        {canManage && isQuotation && invoice.status === "Generated" && !invoice.convertedInvoiceId ? <Button size="sm" variant="outline" onClick={() => navigate(appPath("/invoices"), { state: { convertProformaId: invoice.id } })}>Convert to invoice</Button> : null}
                        {canManage && !isQuotation && invoice.status === "Generated" ? <Button size="icon" variant="ghost" aria-label={`Correct ${invoice.sourceNumber || invoice.number}`} title="Correct issued invoice" onClick={() => openCorrection(invoice)}><FilePenLine /></Button> : null}
                        {canManage && (isQuotation ? invoice.status === "Draft" || !invoice.convertedInvoiceId : canDeleteInvoice(invoice)) ? <Button size="icon" variant="ghost" aria-label={`Delete ${invoice.number}`} title={invoice.status === "Draft" ? "Delete draft" : isQuotation ? `Delete ${docWord}` : "Delete (available for 24 hours after creation)"} onClick={() => setPendingDelete(invoice.id)}><Trash2 /></Button> : null}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              )) : <TableRow><TableCell colSpan={isQuotation ? 8 : 7} className="h-40 text-center text-muted-foreground">{hasInvoiceFilters ? `No ${docWord}s match these filters.` : isQuotation ? "No quotations yet. Use New quotation to create one." : "Add an invoice separately or import your regular invoice spreadsheet."}</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent>
      </Card>}

      {!customersOnly && !isQuotation && canManage ? <Card>
        <CardHeader>
          <CardTitle>Bulk invoice generation</CardTitle>
          <CardDescription>Select the entity once, download the format, fill one invoice line item per row, and upload the completed workbook.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 lg:grid-cols-[minmax(220px,320px)_1fr]">
            <div className="space-y-2">
              <Label htmlFor="bulk-invoice-entity">Entity issuing the invoices</Label>
              <Input id="bulk-invoice-entity" value={bulkEntityName} readOnly aria-label="Entity issuing the invoices" />
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <Button variant="outline" disabled={!bulkEntityName} onClick={() => setShowDownloadChoices(true)}><Download />Download Excel template</Button>
              <Button disabled={!bulkEntityName || bulkImportPending} onClick={openInvoiceFilePicker}>
                {bulkImportPending ? <LoaderCircle className="animate-spin" /> : <Upload />}
                {bulkImportPending ? "Reading workbook…" : "Upload invoice workbook"}
              </Button>
            </div>
          </div>
          {bulkImportMessage ? (
            <p
              role={bulkImportHasError ? "alert" : "status"}
              aria-live="polite"
              className={`rounded-lg border p-3 text-sm ${bulkImportHasError ? "border-destructive/30 bg-destructive/10 text-destructive" : "border-border bg-muted/40 text-foreground"}`}
            >
              {bulkImportMessage}
            </p>
          ) : null}
          <div>
            <p className="mb-2 text-sm font-medium">Required columns</p>
            <div className="flex flex-wrap gap-2">
              {invoiceColumnsRequired.map((column) => <Badge key={column}>{column}</Badge>)}
            </div>
            <p className="mb-2 mt-3 text-sm font-medium">Also required for B2B customers (with a GSTIN)</p>
            <div className="flex flex-wrap gap-2">
              {invoiceColumnsB2b.map((column) => <Badge key={column} variant="outline">{column}</Badge>)}
            </div>
            <p className="mb-2 mt-3 text-sm font-medium">Optional</p>
            <div className="flex flex-wrap gap-2">
              {invoiceColumnsOptional.map((column) => <Badge key={column} variant="secondary">{column}</Badge>)}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">B2C (retail) rows need only the customer name, invoice number, date and amount. Give either the Invoice Total (GST included) or the Taxable Amount; CGST, SGST and IGST can be rates such as 2.5 or 9% or rupee amounts, and ChanaX works out the rest. HSN/SAC defaults to the entity's code. Your own sheet works too: columns are matched by name. Repeat an invoice number on multiple rows to add multiple descriptions to one invoice.</p>
          {bulkEntityName && !bulkCustomers.length ? <p className="text-sm text-destructive">This entity has no existing customers, but you can download and upload the new-customer workbook.</p> : null}
        </CardContent>
      </Card> : null}

      {!customersOnly && canManage && preview.length > 0 ? (
        <div ref={bulkPreviewRef} tabIndex={-1} className="scroll-mt-6 outline-none">
          <Card>
            <CardHeader>
              <CardTitle>Bulk invoice preview</CardTitle>
              <CardDescription>
                {preview.length} invoice{preview.length === 1 ? "" : "s"} ready for {bulkEntityName}{bulkRejections.length ? `, ${bulkRejections.length} row${bulkRejections.length === 1 ? "" : "s"} rejected` : ""}. Nothing is saved until you generate.
                {bulkNewCustomers.length ? ` ${bulkNewCustomers.length} new customer${bulkNewCustomers.length === 1 ? "" : "s"} will also be saved for this entity.` : ""}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {(() => {
                const totals = bulkInvoiceTotals(preview)
                const inr = (value: number) => `₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                const tiles = [["Taxable", totals.taxableAmount], ["CGST", totals.cgstAmount], ["SGST", totals.sgstAmount], ["IGST", totals.igstAmount], ["Invoice total", totals.amount]] as const
                return <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">{tiles.map(([label, value]) => <div key={label} className="rounded-lg border bg-muted/30 p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="font-semibold tabular-nums">{inr(value)}</p></div>)}</div>
              })()}
              {bulkWarnings.map((warning) => <p key={warning} className="flex gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"><TriangleAlert className="mt-0.5 size-4 shrink-0" />{warning}</p>)}
              {bulkRejections.length ? <details className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"><summary className="cursor-pointer font-medium text-destructive">{bulkRejections.length} rejected row{bulkRejections.length === 1 ? "" : "s"} will not be imported</summary><ul className="mt-2 space-y-1 text-muted-foreground">{bulkRejections.map((item) => <li key={`${item.row}-${item.reason}`}>Row {item.row}: {item.reason}.</li>)}</ul></details> : null}
              <div className="max-h-[28rem] overflow-auto rounded-lg border">
              <Table>
                <TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Customer</TableHead><TableHead>Date</TableHead><TableHead className="text-right">Taxable</TableHead><TableHead className="text-right">GST</TableHead><TableHead className="text-right">Total</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
                <TableBody>{preview.map((invoice, index) => <TableRow key={`${invoice.sourceNumber}-${invoice.companyName}-${invoice.date}-${index}`}><TableCell>{invoice.sourceNumber}</TableCell><TableCell>{invoice.companyName}</TableCell><TableCell>{invoice.date}</TableCell><TableCell className="text-right tabular-nums">₹{(invoice.taxableAmount || 0).toLocaleString("en-IN")}</TableCell><TableCell className="text-right tabular-nums">₹{((invoice.cgstAmount || 0) + (invoice.sgstAmount || 0) + (invoice.igstAmount || 0)).toLocaleString("en-IN", { maximumFractionDigits: 2 })}</TableCell><TableCell className="text-right tabular-nums">₹{invoice.amount.toLocaleString("en-IN")}</TableCell><TableCell><Badge variant="secondary">{invoice.status}</Badge></TableCell></TableRow>)}</TableBody>
              </Table>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" onClick={() => { setPreview([]); setBulkNewCustomers([]); setBulkRejections([]); setBulkWarnings([]); setBulkInvoicesSaved(false) }}>{bulkInvoicesSaved ? "Close" : "Cancel"}</Button>
                <Button variant="outline" disabled={bulkDownloadPending} onClick={() => void downloadBulkInvoiceZip()}>
                  <Download />{bulkDownloadPending ? "Preparing ZIP…" : `Download ${preview.length} PDFs (ZIP)`}
                </Button>
                <Button disabled={bulkInvoicesSaved} onClick={async () => {
                  const count = preview.length
                  const customerCount = bulkNewCustomers.length
                  const allowanceError = freeAllowanceError(invoiceAllowance, count)
                  if (allowanceError) {
                    showNotice(allowanceError, true)
                    return
                  }
                  try {
                    if (customerCount) {
                      await addCustomers(bulkNewCustomers)
                      setBulkNewCustomers([])
                    }
                    await addInvoices(preview)
                    await refresh()
                    setBulkInvoicesSaved(true)
                    showNotice(`${count} invoices generated successfully${customerCount ? ` and ${customerCount} new customers were saved` : ""}. You can now download the complete batch as a ZIP.`)
                  } catch (error) {
                    showNotice(customerErrorMessage(error, "The invoice batch could not be saved."), true)
                  }
                }}>
                  {bulkInvoicesSaved ? "Invoices generated" : `Generate ${preview.length} invoices`}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}

      {correctionTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="invoice-correction-title">
          <div className="w-full max-w-xl space-y-5 rounded-xl border bg-background p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div><h2 id="invoice-correction-title" className="text-lg font-semibold">Correct invoice {correctionTarget.sourceNumber || correctionTarget.number}</h2><p className="mt-1 text-sm text-muted-foreground">The issued invoice will remain in the register. It will never be overwritten or renumbered.</p></div>
              <Button size="icon" variant="ghost" aria-label="Close correction dialog" onClick={() => setCorrectionTarget(null)} disabled={correctionSaving}><X /></Button>
            </div>
            <div className="flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"><TriangleAlert className="mt-0.5 size-5 shrink-0" /><p>ChanaX records this workflow but does not cancel an IRN, amend GSTR-1, or issue a statutory credit/debit note on the GST portal. Complete that step with the CA before recording its reference here.</p></div>
            <div className="space-y-2"><Label htmlFor="invoice-correction-method">Correction method</Label><select id="invoice-correction-method" className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" value={correctionMethod} onChange={(event) => { setCorrectionMethod(event.target.value as InvoiceCorrectionMethod); setCorrectionReference(""); setCorrectionError("") }}><option value="cancel_and_replace">Cancel and replace — not reported / no IRN</option><option value="irn_cancelled_and_replace">IRN cancelled within 24 hours — replace invoice</option><option value="gstr1_amendment">Record GSTR-1 amendment</option><option value="credit_note">Record credit note</option><option value="debit_note">Record debit note</option></select></div>
            <div className="space-y-2"><Label htmlFor="invoice-correction-reason">What was wrong?</Label><textarea id="invoice-correction-reason" className="min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" value={correctionReason} onChange={(event) => { setCorrectionReason(event.target.value); setCorrectionError("") }} placeholder="For example: incorrect customer GSTIN or taxable amount." /></div>
            {correctionMethod !== "cancel_and_replace" ? <div className="space-y-2"><Label htmlFor="invoice-correction-reference">External correction reference</Label><Input id="invoice-correction-reference" value={correctionReference} onChange={(event) => { setCorrectionReference(event.target.value); setCorrectionError("") }} placeholder={correctionMethod === "irn_cancelled_and_replace" ? "IRN cancellation acknowledgement" : correctionMethod === "gstr1_amendment" ? "GSTR-1 amendment reference" : correctionMethod === "credit_note" ? "Credit note number" : "Debit note number"} /></div> : null}
            {correctionError ? <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm font-medium text-destructive">{correctionError}</p> : null}
            <div className="flex flex-wrap justify-end gap-2"><Button variant="outline" onClick={() => setCorrectionTarget(null)} disabled={correctionSaving}>Cancel</Button><Button onClick={() => void submitCorrection()} disabled={correctionSaving}>{correctionSaving ? <><LoaderCircle className="animate-spin" />Saving…</> : correctionMethod === "cancel_and_replace" || correctionMethod === "irn_cancelled_and_replace" ? "Prepare replacement" : "Record correction"}</Button></div>
          </div>
        </div>
      ) : null}

      {pdfPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 md:p-6" role="dialog" aria-modal="true" aria-label={`${docLabel} preview`}>
          <div className="flex max-h-[96vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl bg-background shadow-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
              <div>
                <h2 className="font-semibold">{docLabel} preview</h2>
                <p className="text-sm text-muted-foreground">Template: {templateFor(companies.find((company) => company.companyName === pdfPreview.entityName)?.id).preset}{companies.find((company) => company.companyName === pdfPreview.entityName) ? ` (${companies.find((company) => company.companyName === pdfPreview.entityName)?.companyName})` : ""}. The downloaded PDF will use this format.</p>
              </div>
              <div className="flex gap-2">
                {pdfPreview.status === "Draft" || pdfPreview.status === "Generated" ? <Button variant="outline" onClick={() => setShareTarget(pdfPreview)}><Share2 />Share</Button> : null}
                <Button variant="outline" onClick={() => void downloadPdf(pdfPreview)}><Download />Download PDF</Button>
                <Button size="icon" variant="ghost" aria-label={`Close ${docWord} preview`} onClick={() => setPdfPreview(null)}><X /></Button>
              </div>
            </div>
            <div className="overflow-auto bg-muted/70 p-3 md:p-8">
              <InvoicePreview
                invoice={pdfPreview}
                entity={companies.find((company) => company.companyName === pdfPreview.entityName)}
                customer={customers.find((customer) => customer.id === pdfPreview.customerId)
                  || customers.find((customer) => customer.entityId === companies.find((company) => company.companyName === pdfPreview.entityName)?.id && customer.companyName === pdfPreview.companyName)}
                template={templateFor(companies.find((company) => company.companyName === pdfPreview.entityName)?.id)}
                documentType={isQuotation ? "quotation" : "invoice"}
                canRemoveBranding={brandingCanBeRemoved}
              />
            </div>
          </div>
        </div>
      )}

      <DocumentShareDialog
        open={Boolean(shareTarget)}
        title={shareTarget ? `${docWord} ${shareTarget.sourceNumber || shareTarget.number}` : docWord}
        onClose={() => setShareTarget(null)}
        onEmail={async (email) => {
          if (!shareTarget) return
          await emailInvoice(shareTarget, email)
          setShareTarget(null)
        }}
        onWhatsApp={async () => {
          if (!shareTarget) return
          await shareInvoiceOnWhatsApp(shareTarget)
          setShareTarget(null)
        }}
        onWhatsAppSend={async (number) => {
          if (!shareTarget) return
          await sendInvoiceOnWhatsApp(shareTarget, number)
          setShareTarget(null)
        }}
        onShareLink={async () => {
          if (!shareTarget) throw new Error(`Choose the ${docWord} to share.`)
          return shareInvoiceLink(shareTarget)
        }}
      />

      {canManage && showDownloadChoices && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="download-template-title">
          <Card className="w-full max-w-2xl shadow-2xl">
            <CardHeader>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <CardTitle id="download-template-title">Choose customer type</CardTitle>
                  <CardDescription>The Excel file will be prepared for {bulkEntityName} and downloaded with an .xlsx filename.</CardDescription>
                </div>
                <Button size="icon" variant="ghost" aria-label="Close template choices" onClick={() => setShowDownloadChoices(false)}><X /></Button>
              </div>
            </CardHeader>
            <CardContent className="grid gap-4 md:grid-cols-2">
              <Button
                variant="outline"
                disabled={!bulkCustomers.length}
                onClick={() => void downloadBulkWorkbook("existing")}
                className="h-auto min-h-32 items-start justify-start whitespace-normal p-5 text-left"
              >
                <span><span className="block font-semibold">Existing customers</span><span className="mt-2 block text-sm font-normal text-muted-foreground">Prefills all {bulkCustomers.length} saved customers for this entity. Only the amount input columns are empty.</span></span>
              </Button>
              <Button
                variant="outline"
                onClick={() => void downloadBulkWorkbook("new")}
                className="h-auto min-h-32 items-start justify-start whitespace-normal p-5 text-left"
              >
                <span><span className="block font-semibold">New customers</span><span className="mt-2 block text-sm font-normal text-muted-foreground">Provides blank customer-detail rows. Valid customers will be saved automatically when invoices are imported.</span></span>
              </Button>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  )
}
