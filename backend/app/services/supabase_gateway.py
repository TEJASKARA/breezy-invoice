import base64
import json
import logging
import secrets
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote

import httpx

from app.core.config import Settings


class SupabaseGatewayError(RuntimeError):
    pass


class GstRegistrationConflict(SupabaseGatewayError):
    pass


class GstVerificationUnavailable(SupabaseGatewayError):
    pass


logger = logging.getLogger(__name__)


def _token_assurance_level(access_token: str) -> str:
    """The token's authenticator assurance level: "aal1" (password) or "aal2" (MFA)."""
    try:
        payload = access_token.split(".")[1]
        padded = payload + "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(padded))
    except (IndexError, ValueError):  # unreadable token: treat as aal1
        return "aal1"
    is_mfa = isinstance(claims, dict) and claims.get("aal") == "aal2"
    return "aal2" if is_mfa else "aal1"

DOCUMENT_LINK_BUCKET = "document-links"


GSTIN_ALREADY_REGISTERED_MESSAGE = (
    "This GST number is already registered. "
    "Please contact the workspace owner for access."
)


class SupabaseGateway:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    def _service_headers(self) -> dict[str, str]:
        key = self.settings.supabase_service_role_key
        if not self.settings.supabase_url or not key:
            raise SupabaseGatewayError("Supabase backend credentials are missing.")
        return {
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
        }

    async def authenticated_user(self, access_token: str) -> dict[str, Any]:
        if not self.settings.supabase_url or not self.settings.supabase_anon_key:
            raise SupabaseGatewayError("Supabase authentication is not configured.")
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.get(
                f"{self.settings.supabase_url.rstrip('/')}/auth/v1/user",
                headers={
                    "apikey": self.settings.supabase_anon_key,
                    "Authorization": f"Bearer {access_token}",
                },
            )
        if response.status_code != 200:
            raise SupabaseGatewayError("Your ChanaX session is invalid or expired.")
        payload = response.json()
        if not payload.get("id"):
            raise SupabaseGatewayError("Supabase did not return an authenticated user.")
        # Supabase has just accepted this token, so reading its claims is safe.
        # "aal2" means the user also passed a multi-factor (authenticator app) check.
        payload["_aal"] = _token_assurance_level(access_token)
        return payload

    async def record_anonymous_visit(self, visitor_hash: str) -> None:
        await self._request(
            "POST",
            "breezy_anonymous_site_visits",
            json=[{"visitor_hash": visitor_hash}],
            headers={"Prefer": "resolution=ignore-duplicates,return=minimal"},
        )

    async def record_guest_download(self, visitor_hash: str, tool: str) -> None:
        await self._request(
            "POST",
            "breezy_guest_downloads",
            json=[{"visitor_hash": visitor_hash, "tool": tool}],
            headers={"Prefer": "return=minimal"},
        )

    async def create_purge_approval(self, row: dict[str, Any]) -> None:
        await self._request(
            "POST",
            "breezy_platform_purge_approvals",
            json=[row],
            headers={"Prefer": "return=minimal"},
        )

    async def purge_approval(self, request_id: str) -> dict[str, Any] | None:
        rows = await self._get(
            "breezy_platform_purge_approvals",
            {"select": "*", "id": f"eq.{request_id}", "limit": "1"},
        )
        return rows[0] if rows else None

    async def approve_purge(self, request_id: str, approver_id: str) -> None:
        await self._request(
            "PATCH",
            "breezy_platform_purge_approvals",
            params={"id": f"eq.{request_id}", "status": "eq.pending"},
            json={
                "status": "approved",
                "approved_by": approver_id,
                "approved_at": datetime.now(UTC).isoformat(),
            },
            headers={"Prefer": "return=minimal"},
        )

    async def deletion_request_owner(self, workspace_id: str) -> str:
        rows = await self._get(
            "breezy_account_deletion_requests",
            {
                "select": "requested_by",
                "workspace_id": f"eq.{workspace_id}",
                "status": "eq.pending",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError(
                "This workspace is not in a pending deletion recovery period."
            )
        return str(rows[0]["requested_by"])

    async def assert_workspace_member(self, workspace_id: str, user_id: str) -> None:
        rows = await self._get(
            "breezy_workspace_members",
            {
                "select": "id",
                "workspace_id": f"eq.{workspace_id}",
                "user_id": f"eq.{user_id}",
                "status": "eq.active",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError("You do not have access to this workspace.")

    async def assert_workspace_owner(self, workspace_id: str, user_id: str) -> None:
        rows = await self._get(
            "breezy_workspaces",
            {
                "select": "id",
                "id": f"eq.{workspace_id}",
                "owner_user_id": f"eq.{user_id}",
                "status": "eq.active",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError(
                "Only the workspace owner can purchase a subscription."
            )

    async def assert_workspace_employee_letter(
        self, workspace_id: str, letter_id: str, email: str
    ) -> None:
        letters = await self._get(
            "breezy_employee_letters",
            {
                "select": "employee_id",
                "id": f"eq.{letter_id}",
                "workspace_id": f"eq.{workspace_id}",
                "limit": "1",
            },
        )
        if not letters:
            raise SupabaseGatewayError(
                "This employee letter is not saved in the selected workspace."
            )
        rows = await self._get(
            "breezy_employees",
            {
                "select": "payload",
                "id": f"eq.{letters[0]['employee_id']}",
                "workspace_id": f"eq.{workspace_id}",
                "limit": "1",
            },
        )
        normalized_email = email.strip().lower()
        if not any(
            isinstance(row.get("payload"), dict)
            and str(row["payload"].get("email") or "").strip().lower()
            == normalized_email
            for row in rows
        ):
            raise SupabaseGatewayError(
                "This email address is not saved on an employee in this workspace."
            )

    async def assert_workspace_employee_payslips(
        self,
        workspace_id: str,
        employee_id: str,
        payslip_ids: list[str],
        email: str,
    ) -> None:
        """Payslips must belong to this employee, sent only to their saved email."""
        employees = await self._get(
            "breezy_employees",
            {
                "select": "payload",
                "id": f"eq.{employee_id}",
                "workspace_id": f"eq.{workspace_id}",
                "limit": "1",
            },
        )
        if not employees:
            raise SupabaseGatewayError(
                "This employee is not saved in the selected workspace."
            )
        payload = employees[0].get("payload")
        saved_email = (
            str(payload.get("email") or "").strip().lower()
            if isinstance(payload, dict)
            else ""
        )
        if not saved_email:
            raise SupabaseGatewayError(
                "Add an email address to this employee before emailing payslips."
            )
        if saved_email != email.strip().lower():
            raise SupabaseGatewayError(
                "Payslips can only be emailed to the address saved on the employee."
            )
        rows = await self._get(
            "breezy_payslips",
            {
                "select": "id,employee_id",
                "workspace_id": f"eq.{workspace_id}",
                "id": f"in.({','.join(payslip_ids)})",
            },
        )
        found = {
            str(row.get("id")): str(row.get("employee_id") or "") for row in rows
        }
        if any(found.get(payslip_id) != employee_id for payslip_id in payslip_ids):
            raise SupabaseGatewayError(
                "Some selected payslips are not saved for this employee."
            )

    async def assert_workspace_employee_letter_exists(
        self, workspace_id: str, letter_id: str
    ) -> None:
        letters = await self._get(
            "breezy_employee_letters",
            {
                "select": "id",
                "id": f"eq.{letter_id}",
                "workspace_id": f"eq.{workspace_id}",
                "limit": "1",
            },
        )
        if not letters:
            raise SupabaseGatewayError(
                "This employee letter is not saved in the selected workspace."
            )

    async def save_document_link(
        self,
        *,
        workspace_id: str,
        document_type: str,
        document_id: str,
        document_number: str,
        sender_company_name: str,
        filename: str,
        pdf: bytes,
        created_by: str,
    ) -> str:
        """Store the PDF privately and return the document's share token.

        Sharing the same document again replaces its PDF and keeps its link.
        """
        existing = await self._get(
            "breezy_document_links",
            {
                "select": "token",
                "workspace_id": f"eq.{workspace_id}",
                "document_type": f"eq.{document_type}",
                "document_id": f"eq.{document_id}",
                "limit": "1",
            },
        )
        token = (
            str(existing[0]["token"]) if existing else secrets.token_urlsafe(24)
        )
        storage_path = f"{workspace_id}/{token}.pdf"
        headers = self._service_headers()
        headers.update({"Content-Type": "application/pdf", "x-upsert": "true"})
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(
                f"{self.settings.supabase_url.rstrip('/')}/storage/v1/object/"
                f"{DOCUMENT_LINK_BUCKET}/{storage_path}",
                content=pdf,
                headers=headers,
            )
        if response.is_error:
            raise SupabaseGatewayError("The PDF could not be saved for sharing.")
        await self._request(
            "POST",
            "breezy_document_links",
            params={"on_conflict": "workspace_id,document_type,document_id"},
            json=[
                {
                    "token": token,
                    "workspace_id": workspace_id,
                    "document_type": document_type,
                    "document_id": document_id,
                    "document_number": document_number,
                    "sender_company_name": sender_company_name,
                    "filename": filename,
                    "storage_path": storage_path,
                    "created_by": created_by or None,
                    "updated_at": datetime.now(UTC).isoformat(),
                }
            ],
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
        )
        return token

    async def save_expense_bill(self, path: str, content: bytes, mime: str) -> None:
        """Store a bill that has already been checked, using the service role."""
        headers = self._service_headers()
        headers.update({"Content-Type": mime, "x-upsert": "false"})
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(
                f"{self.settings.supabase_url.rstrip('/')}/storage/v1/object/"
                f"expense-bills/{quote(path)}",
                content=content,
                headers=headers,
            )
        if response.is_error:
            raise SupabaseGatewayError("The bill could not be saved. Please try again.")

    async def shared_document(self, token: str) -> dict[str, Any] | None:
        """Look up a share link; None if it or its document no longer exists."""
        rows = await self._get(
            "breezy_document_links",
            {
                "select": (
                    "workspace_id,document_type,document_id,document_number,"
                    "sender_company_name,filename,storage_path,updated_at"
                ),
                "token": f"eq.{token}",
                "limit": "1",
            },
        )
        if not rows:
            return None
        link = rows[0]
        try:
            if link["document_type"] == "employee_letter":
                await self.assert_workspace_employee_letter_exists(
                    str(link["workspace_id"]), str(link["document_id"])
                )
            else:
                await self.assert_workspace_document(
                    str(link["workspace_id"]),
                    str(link["document_id"]),
                    str(link["document_type"]),
                )
        except SupabaseGatewayError:
            return None
        return link

    async def signed_document_url(
        self, storage_path: str, *, expires_in: int, download_name: str | None = None
    ) -> str:
        base = self.settings.supabase_url.rstrip("/")
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.post(
                f"{base}/storage/v1/object/sign/{DOCUMENT_LINK_BUCKET}/{storage_path}",
                json={"expiresIn": expires_in},
                headers=self._service_headers(),
            )
        if response.is_error:
            raise SupabaseGatewayError("The shared PDF could not be opened.")
        signed = str(response.json().get("signedURL") or "")
        if not signed:
            raise SupabaseGatewayError("The shared PDF could not be opened.")
        url = f"{base}/storage/v1{signed}"
        if download_name is not None:
            url += f"&download={quote(download_name)}"
        return url

    async def assert_workspace_document(
        self, workspace_id: str, document_id: str, document_type: str
    ) -> None:
        table = {
            "invoice": "breezy_invoices",
            "quotation": "breezy_proformas",
            "payslip": "breezy_payslips",
        }.get(document_type)
        if not table:
            raise SupabaseGatewayError("This document type cannot be shared.")
        rows = await self._get(
            table,
            {
                "select": "id",
                "id": f"eq.{document_id}",
                "workspace_id": f"eq.{workspace_id}",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError(
                "This document is not saved in the selected workspace."
            )

    async def assert_workspace_permission(
        self, access_token: str, workspace_id: str, permission: str
    ) -> None:
        result = await self.user_rpc(
            access_token,
            "breezy_has_permission",
            {
                "target_workspace_id": workspace_id,
                "required_permission": permission,
            },
        )
        if result is not True:
            raise SupabaseGatewayError(
                "You do not have permission to perform this action."
            )

    async def assert_gstin_available(
        self,
        access_token: str,
        workspace_id: str,
        gstin: str,
        user_id: str | None = None,
    ) -> None:
        result = await self.user_rpc(
            access_token,
            "breezy_is_gstin_available",
            {
                "target_workspace_id": workspace_id,
                "target_gstin": gstin.strip().upper(),
            },
        )
        if result is False:
            logger.warning(
                "GST registration conflict user_id=%s workspace_id=%s gstin_suffix=%s",
                user_id,
                workspace_id,
                gstin[-4:],
            )
            hint = None
            if user_id:
                try:
                    hint = await self._owned_gstin_workspace(
                        user_id, workspace_id, gstin
                    )
                except (SupabaseGatewayError, httpx.HTTPError):
                    logger.warning("GST workspace hint lookup unavailable")
            if hint:
                raise GstRegistrationConflict(
                    f"This GSTIN belongs to your workspace “{hint}”. "
                    "Select that workspace before adding this entity."
                )
            raise GstRegistrationConflict(GSTIN_ALREADY_REGISTERED_MESSAGE)
        if result is not True:
            logger.error(
                "Invalid GST availability response workspace_id=%s", workspace_id
            )
            raise GstVerificationUnavailable(
                "GST verification is temporarily unavailable. Please try again."
            )

    async def _owned_gstin_workspace(
        self, user_id: str, current_workspace_id: str, gstin: str
    ) -> str | None:
        """Disclose names only for other workspaces owned by this signed-in user."""
        owned = await self._get(
            "breezy_workspaces",
            {
                "select": "id,name",
                "owner_user_id": f"eq.{user_id}",
                "status": "eq.active",
            },
        )
        names = {
            str(row["id"]): str(row.get("name") or "your company")
            for row in owned
            if str(row["id"]) != current_workspace_id
        }
        if not names:
            return None
        scope = f"in.({','.join(names)})"
        settings = await self._get(
            "breezy_workspace_settings",
            {
                "select": "workspace_id,setup",
                "workspace_id": scope,
            },
        )
        entities = await self._get(
            "breezy_entities",
            {
                "select": "workspace_id,payload",
                "workspace_id": scope,
                "transferred_at": "is.null",
            },
        )
        for row in settings + entities:
            payload = row.get("setup") or row.get("payload") or {}
            if (
                isinstance(payload, dict)
                and str(payload.get("gstin") or "").strip().upper()
                == gstin.strip().upper()
            ):
                name = names.get(str(row.get("workspace_id")))
                if name:
                    return " ".join(name.split())[:120]
        return None

    async def create_payment_order(
        self,
        *,
        workspace_id: str,
        user_id: str,
        provider_order_id: str,
        plan_key: str,
        amount_paise: int,
        credits: int,
        duration_months: int,
        estimated_monthly_invoices: int | None = None,
        estimated_employees: int | None = None,
    ) -> dict[str, Any]:
        order = {
            "workspace_id": workspace_id,
            "requested_by": user_id,
            "provider_order_id": provider_order_id,
            "plan_key": plan_key,
            "amount_paise": amount_paise,
            "currency": "INR",
            "credits": credits,
            "duration_months": duration_months,
        }
        if estimated_monthly_invoices is not None:
            order["estimated_monthly_invoices"] = estimated_monthly_invoices
        if estimated_employees is not None:
            order["estimated_employees"] = estimated_employees
        response = await self._request(
            "POST",
            "breezy_payment_orders",
            json=[order],
            headers={"Prefer": "return=representation"},
        )
        rows = response.json()
        if not isinstance(rows, list) or not rows:
            raise SupabaseGatewayError("The ChanaX payment order could not be saved.")
        return rows[0]

    async def payment_order(self, provider_order_id: str) -> dict[str, Any]:
        rows = await self._get(
            "breezy_payment_orders",
            {
                "select": "*",
                "provider_order_id": f"eq.{provider_order_id}",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError("The payment order could not be found.")
        return rows[0]

    async def payment_order_by_payment_id(
        self, provider_payment_id: str
    ) -> dict[str, Any]:
        rows = await self._get(
            "breezy_payment_orders",
            {
                "select": "*",
                "provider_payment_id": f"eq.{provider_payment_id}",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError("The payment order could not be found.")
        return rows[0]

    async def payment_orders_between(
        self,
        *,
        status: str,
        created_after: datetime,
        created_before: datetime,
        limit: int,
    ) -> list[dict[str, Any]]:
        return await self._get(
            "breezy_payment_orders",
            {
                "select": (
                    "provider_order_id,provider_payment_id,amount_paise,currency,"
                    "refunded_paise,workspace_id,created_at"
                ),
                "status": f"eq.{status}",
                "and": (
                    f"(created_at.gt.{created_after.isoformat()},"
                    f"created_at.lt.{created_before.isoformat()})"
                ),
                "order": "created_at.asc",
                "limit": str(limit),
            },
        )

    async def payment_history(
        self, workspace_id: str, limit: int = 20
    ) -> list[dict[str, Any]]:
        return await self._get(
            "breezy_payment_orders",
            {
                "select": (
                    "id,plan_key,amount_paise,currency,credits,duration_months,"
                    "estimated_monthly_invoices,estimated_employees,"
                    "status,provider_order_id,provider_payment_id,paid_at,created_at"
                ),
                "workspace_id": f"eq.{workspace_id}",
                "order": "created_at.desc",
                "limit": str(limit),
            },
        )

    async def admin_workspace_by_subscription_code(
        self, subscription_code: str
    ) -> dict[str, Any]:
        normalized_code = subscription_code.strip().upper()
        rows = await self._get(
            "breezy_workspaces",
            {
                "select": "id,name,subscription_code,status",
                "subscription_code": f"eq.{normalized_code}",
                "limit": "1",
            },
        )
        if not rows:
            raise SupabaseGatewayError(
                "No workspace matches that subscription code."
            )
        workspace = rows[0]
        credit_rows = await self._get(
            "breezy_credit_accounts",
            {
                "select": (
                    "free_credits_granted,free_credits_used,"
                    "monthly_credits_remaining,topup_credits_remaining,"
                    "free_quotation_credits_granted,"
                    "free_quotation_credits_used,"
                    "monthly_quotation_credits_remaining,"
                    "topup_quotation_credits_remaining"
                ),
                "workspace_id": f"eq.{workspace['id']}",
                "limit": "1",
            },
        )
        account = credit_rows[0] if credit_rows else {}
        document_credits = max(
            0,
            int(account.get("free_credits_granted") or 0)
            - int(account.get("free_credits_used") or 0),
        ) + int(account.get("monthly_credits_remaining") or 0) + int(
            account.get("topup_credits_remaining") or 0
        )
        quotation_credits = max(
            0,
            int(account.get("free_quotation_credits_granted") or 0)
            - int(account.get("free_quotation_credits_used") or 0),
        ) + int(account.get("monthly_quotation_credits_remaining") or 0) + int(
            account.get("topup_quotation_credits_remaining") or 0
        )
        return {
            "workspace_id": str(workspace["id"]),
            "name": str(workspace.get("name") or "Unnamed workspace"),
            "subscription_code": str(workspace.get("subscription_code") or ""),
            "status": str(workspace.get("status") or "active"),
            "document_credits_remaining": document_credits,
            "quotation_credits_remaining": quotation_credits,
        }

    async def admin_workspaces_by_identifier(
        self, identifier: str
    ) -> list[dict[str, Any]]:
        normalized_identifier = identifier.strip()
        result = await self.service_rpc(
            "breezy_admin_find_workspaces",
            {"search_identifier": normalized_identifier},
        )
        if not isinstance(result, list) or not all(
            isinstance(item, dict) for item in result
        ):
            raise SupabaseGatewayError(
                "Supabase returned an invalid workspace-search result."
            )
        return result

    async def grant_special_credits(
        self,
        *,
        subscription_code: str,
        credit_amount: int,
        reason: str,
        actor_user_id: str,
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_grant_special_credits",
            {
                "target_subscription_code": subscription_code.strip().upper(),
                "credit_amount": credit_amount,
                "adjustment_reason": reason.strip(),
                "target_actor_user_id": actor_user_id,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError(
                "Supabase returned an invalid credit-allocation result."
            )
        return result

    async def admin_analytics_exclusions(self) -> list[dict[str, Any]]:
        result = await self.service_rpc("breezy_admin_analytics_exclusions", {})
        if not isinstance(result, list):
            raise SupabaseGatewayError(
                "Supabase returned an invalid test-account list."
            )
        return [item for item in result if isinstance(item, dict)]

    async def admin_add_analytics_exclusion(
        self, *, email: str, actor_user_id: str, note: str | None = None
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_admin_add_analytics_exclusion",
            {
                "target_email": email.strip(),
                "actor_user_id": actor_user_id,
                "exclusion_note": (note or "").strip() or None,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid test account.")
        return result

    async def admin_remove_analytics_exclusion(self, user_id: str) -> None:
        await self.service_rpc(
            "breezy_admin_remove_analytics_exclusion", {"target_user_id": user_id}
        )

    async def admin_marketing_import(
        self, *, upload: dict[str, Any], leads: list[dict[str, Any]]
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_admin_marketing_import", {"upload": upload, "leads": leads}
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid import result.")
        return result

    async def admin_marketing_summary(self) -> dict[str, Any]:
        result = await self.service_rpc("breezy_admin_marketing_summary", {})
        if not isinstance(result, dict):
            raise SupabaseGatewayError(
                "Supabase returned an invalid marketing summary."
            )
        return result

    async def admin_usage_report(
        self,
        *,
        since_days: int,
        identifier: str | None = None,
        excluded_user_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        normalized_identifier = (identifier or "").strip() or None
        extras: dict[str, Any] | None = None
        if normalized_identifier is None:
            extra_result = await self.service_rpc(
                "breezy_admin_usage_extras", {"since_days": since_days}
            )
            if isinstance(extra_result, dict):
                extras = extra_result
                extras["setup_pending"] = await self._setup_pending_or_empty(
                    excluded_user_ids or []
                )
                extras["signup_methods"] = await self._optional_rpc_list(
                    "breezy_admin_signup_methods", {"since_days": since_days}
                )
        result = await self.service_rpc(
            "breezy_admin_usage_report",
            {
                "since_days": since_days,
                "search_identifier": normalized_identifier,
                "excluded_user_ids": sorted(excluded_user_ids or []),
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid usage report.")
        # Extra platform-wide metrics intentionally exclude a searched workspace/user.
        if extras is not None:
            result["extras"] = extras
        scope = result.get("scope") if isinstance(result.get("scope"), dict) else {}
        workspace_ids = (
            [str(scope.get("workspace_id"))]
            if scope.get("type") == "workspace" and scope.get("workspace_id")
            else [
                str(item.get("workspace_id"))
                for item in scope.get("workspaces") or []
                if isinstance(item, dict) and item.get("workspace_id")
            ]
            if scope.get("type") == "user"
            else []
        )
        if workspace_ids:
            result["workspace_overviews"] = await self._optional_rpc_list(
                "breezy_admin_workspace_overview",
                {"target_workspace_ids": workspace_ids, "since_days": since_days},
            )
        return result

    async def _optional_rpc_list(
        self, function_name: str, payload: dict[str, Any]
    ) -> list[dict[str, Any]]:
        # Optional analytics panels must not break the report (e.g. before a
        # migration is applied).
        try:
            result = await self.service_rpc(function_name, payload)
        except (SupabaseGatewayError, httpx.HTTPError):
            logger.warning("Optional analytics %s unavailable", function_name)
            return []
        return [item for item in result if isinstance(item, dict)] if isinstance(
            result, list
        ) else []

    async def create_payment_link_record(self, record: dict[str, Any]) -> None:
        await self._request(
            "POST",
            "breezy_payment_links",
            json=[record],
            headers={"Prefer": "return=minimal"},
        )

    async def update_payment_link(self, link_id: str, changes: dict[str, Any]) -> None:
        await self._request(
            "PATCH",
            "breezy_payment_links",
            params={"id": f"eq.{link_id}"},
            json={**changes, "updated_at": datetime.now(UTC).isoformat()},
            headers={"Prefer": "return=minimal"},
        )

    async def payment_link_record(self, link_id: str) -> dict[str, Any]:
        rows = await self._get(
            "breezy_payment_links", {"select": "*", "id": f"eq.{link_id}", "limit": "1"}
        )
        if not rows:
            raise SupabaseGatewayError("This payment link could not be found.")
        return rows[0]

    async def payment_link_records(self, limit: int = 50) -> list[dict[str, Any]]:
        return await self._get(
            "breezy_payment_links",
            {
                "select": "*,workspace:breezy_workspaces(name,subscription_code)",
                "order": "created_at.desc",
                "limit": str(limit),
            },
        )

    async def settle_payment_link(
        self,
        *,
        provider_link_id: str,
        provider_order_id: str,
        provider_payment_id: str,
        amount_paise: int,
        event_id: str | None = None,
        event_type: str = "payment_link.paid",
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_settle_payment_link",
            {
                "target_provider_link_id": provider_link_id,
                "target_provider_order_id": provider_order_id,
                "target_provider_payment_id": provider_payment_id,
                "target_amount_paise": amount_paise,
                "target_event_id": event_id,
                "target_event_type": event_type,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid settlement.")
        return result

    async def admin_setup_pending(
        self, excluded_user_ids: list[str] | None = None
    ) -> list[dict[str, Any]]:
        """Users who signed up but never saved their workspace setup."""
        result = await self.service_rpc(
            "breezy_admin_setup_pending",
            {"excluded_user_ids": sorted(excluded_user_ids or [])},
        )
        if not isinstance(result, list):
            raise SupabaseGatewayError(
                "Supabase returned an invalid pending-setup list."
            )
        return [item for item in result if isinstance(item, dict)]

    async def _setup_pending_or_empty(
        self, excluded_user_ids: list[str]
    ) -> list[dict[str, Any]]:
        # Analytics must still load if this optional list is unavailable.
        try:
            return await self.admin_setup_pending(excluded_user_ids)
        except (SupabaseGatewayError, httpx.HTTPError):
            logger.warning("Pending-setup list unavailable for usage analytics")
            return []

    async def admin_setup_target(self, identifier: str) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_admin_setup_target", {"search_identifier": identifier.strip()}
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid user lookup.")
        return result

    async def admin_gstin_available(self, workspace_id: str, gstin: str) -> bool:
        result = await self.service_rpc(
            "breezy_admin_gstin_available",
            {"target_workspace_id": workspace_id, "target_gstin": gstin},
        )
        if not isinstance(result, bool):
            raise GstVerificationUnavailable(
                "GSTIN availability could not be checked. Please try again."
            )
        return result

    async def admin_complete_setup(
        self,
        *,
        workspace_id: str,
        setup: dict[str, Any],
        entity_id: str,
        entity: dict[str, Any],
        actor_user_id: str,
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_admin_complete_setup",
            {
                "target_workspace_id": workspace_id,
                "setup_payload": setup,
                "entity_id": entity_id,
                "entity_payload": entity,
                "target_actor_user_id": actor_user_id,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid setup result.")
        return result

    async def apply_razorpay_payment(
        self,
        *,
        provider_order_id: str,
        provider_payment_id: str,
        event_id: str | None = None,
        event_type: str = "payment.captured",
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "breezy_apply_razorpay_payment",
            {
                "target_provider_order_id": provider_order_id,
                "target_provider_payment_id": provider_payment_id,
                "target_event_id": event_id,
                "target_event_type": event_type,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("The payment could not be applied to ChanaX.")
        return result

    async def record_razorpay_event(
        self,
        *,
        provider_order_id: str,
        provider_payment_id: str,
        event_id: str,
        event_type: str,
        amount_paise: int = 0,
    ) -> None:
        await self.service_rpc(
            "breezy_record_razorpay_event",
            {
                "target_provider_order_id": provider_order_id,
                "target_provider_payment_id": provider_payment_id,
                "target_event_id": event_id,
                "target_event_type": event_type,
                "target_amount_paise": amount_paise,
            },
        )

    async def user_rpc(
        self, access_token: str, function_name: str, payload: dict[str, Any]
    ) -> Any:
        if not self.settings.supabase_url or not self.settings.supabase_anon_key:
            raise SupabaseGatewayError("Supabase authentication is not configured.")
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.post(
                f"{self.settings.supabase_url.rstrip('/')}/rest/v1/rpc/{function_name}",
                json=payload,
                headers={
                    "apikey": self.settings.supabase_anon_key,
                    "Authorization": f"Bearer {access_token}",
                    "Content-Type": "application/json",
                },
            )
        if response.is_error:
            detail = ""
            try:
                detail = str(response.json().get("message") or "")
            except (ValueError, AttributeError):
                pass
            raise SupabaseGatewayError(
                detail or f"Supabase request failed ({response.status_code})."
            )
        if response.status_code == 204 or not response.content:
            return None
        return response.json()

    async def service_rpc(self, function_name: str, payload: dict[str, Any]) -> Any:
        async with httpx.AsyncClient(timeout=20) as client:
            response = await client.post(
                f"{self.settings.supabase_url.rstrip('/')}/rest/v1/rpc/{function_name}",
                json=payload,
                headers=self._service_headers(),
            )
        if response.is_error:
            detail = ""
            try:
                detail = str(response.json().get("message") or "")
            except (ValueError, AttributeError):
                pass
            raise SupabaseGatewayError(
                detail or f"Supabase request failed ({response.status_code})."
            )
        if response.status_code == 204 or not response.content:
            return None
        return response.json()

    async def send_auth_invitation(
        self,
        email: str,
        redirect_to: str,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        headers = self._service_headers()
        async with httpx.AsyncClient(timeout=20) as client:
            response = await client.post(
                f"{self.settings.supabase_url.rstrip('/')}/auth/v1/invite",
                params={"redirect_to": redirect_to},
                json={"email": email, "data": metadata or {}},
                headers=headers,
            )
        if response.is_error:
            detail = ""
            try:
                payload = response.json()
                detail = str(
                    payload.get("msg")
                    or payload.get("message")
                    or payload.get("error_description")
                    or ""
                )
            except (ValueError, AttributeError):
                pass
            raise SupabaseGatewayError(
                detail or "Supabase could not send the invitation email."
            )

    # --- Sales portal -----------------------------------------------------

    async def create_auth_user(
        self, *, phone: str, email: str | None, full_name: str
    ) -> dict[str, Any]:
        """Create a login for someone a sales rep or admin signs up.

        The phone (digits with country code) is confirmed so the owner can sign
        in with an SMS code. An email is stored unconfirmed: the person
        confirms it themselves the first time they use it to sign in.
        """
        body: dict[str, Any] = {
            "phone": phone,
            "phone_confirm": True,
            "user_metadata": {"full_name": full_name, "phone": f"+{phone}"},
        }
        if email:
            body["email"] = email
            body["email_confirm"] = False
        async with httpx.AsyncClient(timeout=20) as client:
            response = await client.post(
                f"{self.settings.supabase_url.rstrip('/')}/auth/v1/admin/users",
                json=body,
                headers=self._service_headers(),
            )
        if response.is_error:
            detail = ""
            try:
                payload = response.json()
                detail = str(
                    payload.get("msg")
                    or payload.get("message")
                    or payload.get("error_description")
                    or ""
                )
            except (ValueError, AttributeError):
                pass
            raise SupabaseGatewayError(
                detail or "The ChanaX login could not be created."
            )
        user = response.json()
        if not isinstance(user, dict) or not user.get("id"):
            raise SupabaseGatewayError("Supabase returned an invalid new user.")
        return user

    async def find_account(
        self, phone: str | None, email: str | None
    ) -> dict[str, Any] | None:
        result = await self.service_rpc(
            "chanax_find_account", {"target_phone": phone, "target_email": email}
        )
        return result if isinstance(result, dict) else None

    async def sales_rep_profile(self, user_id: str) -> dict[str, Any] | None:
        result = await self.service_rpc(
            "chanax_sales_rep_profile", {"target_user_id": user_id}
        )
        return result if isinstance(result, dict) else None

    async def admin_save_sales_rep(
        self,
        *,
        user_id: str,
        full_name: str,
        commission_percent: float,
        active: bool,
        actor_user_id: str,
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "chanax_admin_save_sales_rep",
            {
                "target_user_id": user_id,
                "target_full_name": full_name,
                "target_commission_percent": commission_percent,
                "target_active": active,
                "target_actor_user_id": actor_user_id,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid sales rep.")
        return result

    async def admin_record_sales_payout(
        self,
        *,
        rep_id: str,
        amount_paise: int,
        note: str,
        paid_on: str | None,
        actor_user_id: str,
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "chanax_admin_record_sales_payout",
            {
                "target_rep_id": rep_id,
                "target_amount_paise": amount_paise,
                "target_note": note,
                "target_paid_on": paid_on,
                "target_actor_user_id": actor_user_id,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid payout.")
        return result

    async def admin_sales_report(self) -> list[dict[str, Any]]:
        result = await self.service_rpc("chanax_admin_sales_report", {})
        if not isinstance(result, list):
            raise SupabaseGatewayError("Supabase returned an invalid sales report.")
        return [item for item in result if isinstance(item, dict)]

    async def sales_link_client(self, rep_id: str, workspace_id: str) -> None:
        await self.service_rpc(
            "chanax_sales_link_client",
            {"target_rep_id": rep_id, "target_workspace_id": workspace_id},
        )

    async def sales_clients(self, rep_id: str | None) -> list[dict[str, Any]]:
        result = await self.service_rpc(
            "chanax_sales_clients", {"target_rep_id": rep_id}
        )
        if not isinstance(result, list):
            raise SupabaseGatewayError("Supabase returned an invalid client list.")
        return [item for item in result if isinstance(item, dict)]

    async def sales_client_detail(
        self, rep_id: str, workspace_id: str
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "chanax_sales_client_detail",
            {"target_rep_id": rep_id, "target_workspace_id": workspace_id},
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid client.")
        return result

    async def sales_invite_user(
        self, *, rep_id: str, workspace_id: str, email: str, role: str
    ) -> dict[str, Any]:
        result = await self.service_rpc(
            "chanax_sales_invite_user",
            {
                "target_rep_id": rep_id,
                "target_workspace_id": workspace_id,
                "target_email": email,
                "target_role": role,
            },
        )
        if not isinstance(result, dict):
            raise SupabaseGatewayError("Supabase returned an invalid invitation.")
        return result

    async def sales_revoke_invitation(self, workspace_id: str, email: str) -> None:
        await self.service_rpc(
            "chanax_sales_revoke_invitation",
            {"target_workspace_id": workspace_id, "target_email": email},
        )

    async def cached_gstin(self, gstin: str) -> dict[str, Any] | None:
        rows = await self._get(
            "breezy_gstin_cache",
            {"select": "payload", "gstin": f"eq.{gstin}", "limit": "1"},
        )
        if not rows:
            return None
        payload = rows[0].get("payload")
        return payload if isinstance(payload, dict) else None

    async def cache_gstin(self, gstin: str, payload: dict[str, Any]) -> None:
        await self._request(
            "POST",
            "breezy_gstin_cache",
            params={"on_conflict": "gstin"},
            json=[{"gstin": gstin, "provider": "whitebooks", "payload": payload}],
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
        )

    async def verify_workspace_gstin(self, workspace_id: str, gstin: str) -> bool:
        rows = await self._get(
            "breezy_workspace_settings",
            {"select": "setup", "workspace_id": f"eq.{workspace_id}", "limit": "1"},
        )
        if not rows:
            return False
        setup = rows[0].get("setup")
        if not isinstance(setup, dict):
            return False
        configured = str(setup.get("gstin") or "").strip().upper()
        if configured != gstin:
            return False
        await self._request(
            "POST",
            "breezy_credit_accounts",
            params={"on_conflict": "workspace_id"},
            json=[
                {
                    "workspace_id": workspace_id,
                    "gst_status": "verified",
                    "verified_gstin": gstin,
                    "free_credits_granted": 60,
                }
            ],
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
        )
        return True

    async def due_account_deletions(self) -> list[dict[str, Any]]:
        return await self._get(
            "breezy_account_deletion_requests",
            {
                "select": "workspace_id,requested_by,purge_after",
                "status": "eq.pending",
                "purge_after": "lte.now()",
            },
        )

    async def cleanup_deleted_entity_files(self) -> int:
        """Retry exact-path cleanup, preserving bills used by surviving records."""
        pending = await self._get(
            "breezy_entity_file_cleanup",
            {"select": "id,bill_path", "order": "created_at,id", "limit": "100"},
        )
        cleaned = 0
        for item in pending:
            path = str(item["bill_path"])
            references = await self._get(
                "breezy_expenses",
                {"select": "id", "payload->>billPath": f"eq.{path}", "limit": "1"},
            )
            if not references:
                await self._delete_storage_objects("expense-bills", [path])
                cleaned += 1
            # Shared files stay; deleting their final expense queues them again.
            # Storage failures leave the entry queued for the next cron run.
            await self._request(
                "DELETE", "breezy_entity_file_cleanup",
                params={"id": f"eq.{item['id']}"},
            )
        return cleaned

    async def permanently_delete_workspace(
        self, workspace_id: str, owner_user_id: str
    ) -> None:
        headers = self._service_headers()
        expense_rows: list[dict[str, Any]] = []
        source_after: str | None = None
        while True:
            source_params = {
                "select": "id,payload",
                "workspace_id": f"eq.{workspace_id}",
                "order": "id",
                "limit": "1000",
            }
            if source_after:
                source_params["id"] = f"gt.{source_after}"
            page = await self._get(
                "breezy_expenses",
                source_params,
            )
            expense_rows.extend(page)
            if len(page) < 1000:
                break
            source_after = str(page[-1]["id"])
        expense_bill_paths = [
            str(payload.get("billPath"))
            for row in expense_rows
            if isinstance((payload := row.get("payload")), dict)
            and payload.get("billPath")
        ]
        # Uploaded paths retain their original owner prefix after an approved move.
        # Never purge files still referenced by another workspace.
        other_expenses: list[dict[str, Any]] = []
        protected_after: str | None = None
        while True:
            protected_params = {
                "select": "id,payload",
                "workspace_id": f"neq.{workspace_id}",
                "payload->>billPath": "not.is.null",
                "order": "id",
                "limit": "1000",
            }
            if protected_after:
                protected_params["id"] = f"gt.{protected_after}"
            page = await self._get(
                "breezy_expenses",
                protected_params,
            )
            other_expenses.extend(page)
            if len(page) < 1000:
                break
            protected_after = str(page[-1]["id"])
        protected_paths = {
            str(payload["billPath"])
            for row in other_expenses
            if isinstance((payload := row.get("payload")), dict)
            and payload.get("billPath")
        }
        await self._delete_storage_objects(
            "expense-bills",
            [path for path in expense_bill_paths if path not in protected_paths],
        )
        await self._delete_storage_prefix(DOCUMENT_LINK_BUCKET, workspace_id)
        # Also clean older uploads created before expenses were workspace-scoped.
        await self._delete_storage_prefix(
            "expense-bills", owner_user_id, protected_paths=protected_paths
        )
        async with httpx.AsyncClient(timeout=20) as client:
            response = await client.delete(
                f"{self.settings.supabase_url.rstrip('/')}/auth/v1/admin/users/{owner_user_id}",
                headers=headers,
            )
        if response.status_code == 404:
            await self._request(
                "DELETE",
                "breezy_workspaces",
                params={
                    "id": f"eq.{workspace_id}",
                    "owner_user_id": f"eq.{owner_user_id}",
                },
                headers={"Prefer": "return=minimal"},
            )
            return
        if response.is_error:
            raise SupabaseGatewayError(
                "The authentication account could not be removed "
                f"({response.status_code})."
            )

    async def _delete_storage_prefix(
        self, bucket: str, root_prefix: str, *, protected_paths: set[str] | None = None
    ) -> None:
        files: list[str] = []
        headers = self._service_headers()

        async def collect(prefix: str) -> None:
            offset = 0
            while True:
                async with httpx.AsyncClient(timeout=20) as client:
                    response = await client.post(
                        f"{self.settings.supabase_url.rstrip('/')}/storage/v1/object/list/{bucket}",
                        json={"prefix": prefix, "limit": 100, "offset": offset},
                        headers=headers,
                    )
                if response.status_code == 404:
                    return
                if response.is_error:
                    raise SupabaseGatewayError(
                        "Stored account files could not be enumerated for deletion."
                    )
                rows = response.json()
                if not isinstance(rows, list) or not rows:
                    return
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    name = str(row.get("name") or "")
                    if not name:
                        continue
                    path = f"{prefix.rstrip('/')}/{name}"
                    if row.get("id"):
                        files.append(path)
                    else:
                        await collect(path)
                if len(rows) < 100:
                    return
                offset += len(rows)

        await collect(root_prefix)
        await self._delete_storage_objects(
            bucket, [path for path in files if path not in (protected_paths or set())]
        )

    async def _delete_storage_objects(self, bucket: str, files: list[str]) -> None:
        if not files:
            return
        headers = self._service_headers()
        unique_files = list(dict.fromkeys(files))
        for start in range(0, len(unique_files), 100):
            async with httpx.AsyncClient(timeout=20) as client:
                response = await client.request(
                    "DELETE",
                    f"{self.settings.supabase_url.rstrip('/')}/storage/v1/object/{bucket}",
                    json={"prefixes": unique_files[start : start + 100]},
                    headers=headers,
                )
            if response.is_error and response.status_code != 404:
                raise SupabaseGatewayError(
                    "Stored account files could not be permanently deleted."
                )

    async def _get(self, table: str, params: dict[str, str]) -> list[dict[str, Any]]:
        response = await self._request("GET", table, params=params)
        payload = response.json()
        return payload if isinstance(payload, list) else []

    async def _request(
        self,
        method: str,
        table: str,
        *,
        params: dict[str, str] | None = None,
        json: Any = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        request_headers = self._service_headers()
        request_headers.update(headers or {})
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.request(
                method,
                f"{self.settings.supabase_url.rstrip('/')}/rest/v1/{table}",
                params=params,
                json=json,
                headers=request_headers,
            )
        if response.is_error:
            raise SupabaseGatewayError(
                f"Supabase backend request failed ({response.status_code})."
            )
        return response
