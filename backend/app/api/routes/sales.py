"""Sales portal: field sales reps sign up vendors as ChanaX clients.

A rep creates the client's login, completes the business setup, adds users
and sends Razorpay payment links for the standard plans. Platform admins
manage reps, their commission and payouts (``admin_router``).
"""

import logging
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status

from app.api.routes.admin import (
    _admin,
    _normalized_gstin,
    _sync_link_status,
)
from app.api.routes.gst import _address, _bearer_token, lookup_active_taxpayer
from app.core.config import Settings, get_settings
from app.schemas.gst import GstVerificationResponse
from app.schemas.sales import (
    SalesClientCreateRequest,
    SalesClientCreateResponse,
    SalesClientDetail,
    SalesClientListResponse,
    SalesMeResponse,
    SalesPaymentLink,
    SalesPaymentLinkRequest,
    SalesPaymentLinkResponse,
    SalesPayoutRequest,
    SalesPlan,
    SalesRepCreateRequest,
    SalesRepListResponse,
    SalesRepReport,
    SalesRepResponse,
    SalesRepUpdateRequest,
    SalesSetupRequest,
    SalesSetupResponse,
    SalesUserRequest,
    SalesUserResponse,
)
from app.services.email_sender import (
    EmailConfigurationError,
    EmailDeliveryError,
    send_account_ready_email,
)
from app.services.razorpay import (
    BILLING_PLANS,
    RazorpayClient,
    RazorpayConfigurationError,
    RazorpayRequestError,
)
from app.services.supabase_gateway import (
    GstVerificationUnavailable,
    SupabaseGateway,
    SupabaseGatewayError,
)
from app.services.whitebooks import WhiteBooksConfigurationError, WhiteBooksRequestError

router = APIRouter()
admin_router = APIRouter()
logger = logging.getLogger(__name__)

STANDARD_PLAN_KEYS = ("monthly", "quarterly", "annual", "three_year")
NOT_A_REP = "This account does not have ChanaX sales access."
INACTIVE_REP = "Your ChanaX sales access has been switched off."


def _plans() -> list[SalesPlan]:
    return [
        SalesPlan(
            key=key,
            name=BILLING_PLANS[key].name,
            base_amount_paise=BILLING_PLANS[key].base_amount_paise,
            gst_amount_paise=BILLING_PLANS[key].gst_amount_paise,
            amount_paise=BILLING_PLANS[key].amount_paise,
            credits=BILLING_PLANS[key].credits,
            duration_months=BILLING_PLANS[key].duration_months,
        )
        for key in STANDARD_PLAN_KEYS
    ]


def _http_error(exc: SupabaseGatewayError) -> HTTPException:
    """Map database messages to status codes the portal can act on."""
    message = str(exc)
    lowered = message.lower()
    if "not found" in lowered or "no longer exists" in lowered:
        code = status.HTTP_404_NOT_FOUND
    elif "already" in lowered:
        code = status.HTTP_409_CONFLICT
    elif "not active" in lowered or "switched off" in lowered:
        code = status.HTTP_403_FORBIDDEN
    else:
        code = status.HTTP_400_BAD_REQUEST
    return HTTPException(status_code=code, detail=message)


async def _rep(
    gateway: SupabaseGateway, authorization: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The signed-in user and their active sales-rep profile, or 403."""
    user = await gateway.authenticated_user(_bearer_token(authorization))
    profile = await gateway.sales_rep_profile(str(user["id"]))
    if not profile:
        raise HTTPException(status.HTTP_403_FORBIDDEN, NOT_A_REP)
    if not profile.get("active"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, INACTIVE_REP)
    return user, profile


async def _detail(
    gateway: SupabaseGateway, rep_id: str, workspace_id: str
) -> SalesClientDetail:
    return SalesClientDetail(**await gateway.sales_client_detail(rep_id, workspace_id))


# --- Sales rep ---------------------------------------------------------------


@router.get("/me", response_model=SalesMeResponse)
async def sales_me(
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesMeResponse:
    """Whether the signed-in user is a sales rep (any user may ask)."""
    gateway = SupabaseGateway(settings)
    try:
        user = await gateway.authenticated_user(_bearer_token(authorization))
        profile = await gateway.sales_rep_profile(str(user["id"]))
    except SupabaseGatewayError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    if not profile:
        return SalesMeResponse(is_sales_rep=False)
    return SalesMeResponse(
        is_sales_rep=True,
        active=bool(profile.get("active")),
        full_name=str(profile.get("full_name") or ""),
        email=profile.get("email"),
        phone=profile.get("phone"),
        commission_percent=float(profile.get("commission_percent") or 0),
        plans=_plans() if profile.get("active") else [],
    )


@router.get("/clients", response_model=SalesClientListResponse)
async def list_clients(
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesClientListResponse:
    gateway = SupabaseGateway(settings)
    try:
        user, _ = await _rep(gateway, authorization)
        rows = await gateway.sales_clients(str(user["id"]))
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesClientListResponse(clients=rows)


@router.post("/clients", response_model=SalesClientCreateResponse)
async def create_client(
    request: SalesClientCreateRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesClientCreateResponse:
    """Create the owner's login and workspace, and link it to this rep."""
    gateway = SupabaseGateway(settings)
    try:
        user, _ = await _rep(gateway, authorization)
        existing = await gateway.find_account(request.phone, request.email)
        if existing:
            by = "mobile number" if existing.get("matched_by") == "phone" else "email"
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                f"A ChanaX account already uses this {by}. Ask ChanaX support "
                "to link the existing account to you.",
            )
        created = await gateway.create_auth_user(
            phone=request.phone, email=request.email, full_name=request.full_name
        )
        # Sign-up creates the owner's workspace in the same transaction.
        account = await gateway.find_account(request.phone, None)
        workspace_id = str((account or {}).get("workspace_id") or "")
        if not workspace_id:
            raise SupabaseGatewayError(
                "The login was created but its workspace was not. "
                "Contact ChanaX support."
            )
        await gateway.sales_link_client(str(user["id"]), workspace_id)
        client = await _detail(gateway, str(user["id"]), workspace_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    logger.info(
        "Sales rep created client workspace_id=%s owner=%s rep=%s",
        workspace_id,
        created.get("id"),
        user.get("id"),
    )
    return SalesClientCreateResponse(
        client=client,
        message=(
            f"Login created. {request.full_name} can sign in at chanax.in with "
            f"+{request.phone} and the SMS code. Next, fill in the business details."
        ),
    )


@router.get("/clients/{workspace_id}", response_model=SalesClientDetail)
async def client_detail(
    workspace_id: str,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesClientDetail:
    gateway = SupabaseGateway(settings)
    try:
        user, _ = await _rep(gateway, authorization)
        return await _detail(gateway, str(user["id"]), workspace_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc


@router.get("/clients/{workspace_id}/gstin", response_model=GstVerificationResponse)
async def lookup_client_gstin(
    workspace_id: str,
    gstin: Annotated[str, Query(min_length=15, max_length=15)],
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> GstVerificationResponse:
    """Fetch registered GST details for the client without saving."""
    normalized = _normalized_gstin(gstin)
    gateway = SupabaseGateway(settings)
    try:
        user, _ = await _rep(gateway, authorization)
        await gateway.sales_client_detail(str(user["id"]), workspace_id)
        if not await gateway.admin_gstin_available(workspace_id, normalized):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This GST number is already registered to another ChanaX "
                "workspace.",
            )
        (
            data,
            cached,
            legal_name,
            trade_name,
            registration_status,
        ) = await lookup_active_taxpayer(gateway, normalized)
    except GstVerificationUnavailable as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    except WhiteBooksConfigurationError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except WhiteBooksRequestError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return GstVerificationResponse(
        workspace_id=workspace_id,
        gstin=normalized,
        pan=normalized[2:12],
        cached=cached,
        legal_name=legal_name,
        trade_name=trade_name,
        registration_status=registration_status,
        billing_address=_address(data),
        premises_address=_address(data),
        data=data,
    )


@router.post("/clients/{workspace_id}/setup", response_model=SalesSetupResponse)
async def complete_client_setup(
    workspace_id: str,
    request: SalesSetupRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesSetupResponse:
    """Save the business setup and first entity, as onboarding would."""
    gateway = SupabaseGateway(settings)
    setup = {**request.setup, "accountType": "founder"}
    has_gstin = bool(setup.get("hasGstin"))
    gstin = str(setup.get("gstin") or "")
    try:
        user, _ = await _rep(gateway, authorization)
        rep_id = str(user["id"])
        await gateway.sales_client_detail(rep_id, workspace_id)
        if has_gstin:
            gstin = _normalized_gstin(gstin)
            await lookup_active_taxpayer(gateway, gstin)
            setup["gstin"] = gstin
        else:
            setup["gstin"] = ""
        result = await gateway.admin_complete_setup(
            workspace_id=workspace_id,
            setup=setup,
            entity_id=request.entity_id,
            entity={**request.entity, "gstin": setup["gstin"]},
            actor_user_id=rep_id,
        )
        gst_verified = (
            await gateway.verify_workspace_gstin(workspace_id, gstin)
            if has_gstin
            else False
        )
    except GstVerificationUnavailable as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    except WhiteBooksConfigurationError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except WhiteBooksRequestError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    email = str(result.get("email") or "")
    email_sent = False
    if request.notify_user and email:
        try:
            await send_account_ready_email(
                settings,
                to_email=email,
                recipient_name=str(result.get("full_name") or ""),
                firm_name=str(setup.get("firmName") or "your business"),
                login_url=f"{settings.frontend_url.rstrip('/')}/login",
            )
            email_sent = True
        except (EmailConfigurationError, EmailDeliveryError):
            logger.exception("Account-ready email failed workspace_id=%s", workspace_id)
    logger.info(
        "Sales rep completed setup workspace_id=%s rep=%s", workspace_id, rep_id
    )
    parts = ["Business setup saved."]
    if has_gstin:
        parts.append(
            "GSTIN verified and free credits added."
            if gst_verified
            else "GSTIN saved, but free-credit verification did not complete."
        )
    if request.notify_user and email:
        parts.append(
            f"Email sent to {email}." if email_sent else "The email could not be sent."
        )
    try:
        client = await _detail(gateway, rep_id, workspace_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesSetupResponse(
        message=" ".join(parts),
        gst_verified=gst_verified,
        email_sent=email_sent,
        client=client,
    )


@router.post("/clients/{workspace_id}/users", response_model=SalesUserResponse)
async def add_client_user(
    workspace_id: str,
    request: SalesUserRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesUserResponse:
    """Give someone access to the client's workspace (same seat rules as owners)."""
    gateway = SupabaseGateway(settings)
    email_sent = False
    try:
        user, _ = await _rep(gateway, authorization)
        rep_id = str(user["id"])
        result = await gateway.sales_invite_user(
            rep_id=rep_id,
            workspace_id=workspace_id,
            email=request.email,
            role=request.role,
        )
        kind = "member" if result.get("kind") == "member" else "invitation"
        if kind == "invitation":
            try:
                await gateway.send_auth_invitation(
                    request.email,
                    settings.team_invite_redirect_url,
                    {"invited_to_workspace": workspace_id},
                )
                email_sent = True
            except SupabaseGatewayError:
                await gateway.sales_revoke_invitation(workspace_id, request.email)
                raise
        client = await _detail(gateway, rep_id, workspace_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesUserResponse(
        kind=kind,
        email=request.email,
        email_sent=email_sent,
        message=(
            f"{request.email} already had a ChanaX login and now has access."
            if kind == "member"
            else f"Invitation email sent to {request.email}."
        ),
        client=client,
    )


@router.post(
    "/clients/{workspace_id}/payment-links", response_model=SalesPaymentLinkResponse
)
async def create_client_payment_link(
    workspace_id: str,
    request: SalesPaymentLinkRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesPaymentLinkResponse:
    """Razorpay link for a standard plan; credits apply when it is paid."""
    gateway = SupabaseGateway(settings)
    razorpay = RazorpayClient(settings)
    plan = BILLING_PLANS[request.plan_key]
    link_id = str(uuid.uuid4())
    try:
        user, profile = await _rep(gateway, authorization)
        rep_id = str(user["id"])
        client = await gateway.sales_client_detail(rep_id, workspace_id)
        if client.get("workspace_status") != "active":
            raise SupabaseGatewayError("Payment links need an active workspace.")
        if not client.get("setup_completed"):
            raise SupabaseGatewayError(
                "Complete the business setup before sending a payment link."
            )
        phone = str(client.get("owner_phone") or "")
        description = f"ChanaX {plan.name} plan"
        record = {
            "id": link_id,
            "workspace_id": workspace_id,
            "created_by": rep_id,
            "description": description,
            "base_amount_paise": plan.base_amount_paise,
            "gst_amount_paise": plan.gst_amount_paise,
            "amount_paise": plan.amount_paise,
            "credits": plan.credits,
            "duration_months": plan.duration_months,
            "customer_name": client.get("firm_name") or client.get("owner_name"),
            "customer_email": client.get("owner_email"),
            "customer_phone": phone or None,
            "status": "creating",
            "sales_rep_id": rep_id,
            "plan_key": plan.key,
            "commission_percent": float(profile.get("commission_percent") or 0),
        }
        await gateway.create_payment_link_record(record)
        try:
            link = await razorpay.create_payment_link(
                reference_id=link_id,
                amount_paise=plan.amount_paise,
                description=description,
                customer={
                    "name": str(record["customer_name"] or ""),
                    "email": str(client.get("owner_email") or ""),
                    "contact": phone,
                },
                notes={
                    "chanax_payment_link_id": link_id,
                    "workspace_id": workspace_id,
                    "subscription_code": str(client.get("subscription_code") or ""),
                    "plan_key": plan.key,
                    "credits": str(plan.credits),
                    "duration_months": str(plan.duration_months),
                    "base_amount_paise": str(plan.base_amount_paise),
                    "gst_amount_paise": str(plan.gst_amount_paise),
                    "sales_rep_id": rep_id,
                },
                notify=request.notify_customer,
            )
        except (RazorpayConfigurationError, RazorpayRequestError):
            await gateway.update_payment_link(link_id, {"status": "failed"})
            raise
        changes = {
            "provider_link_id": str(link["id"]),
            "short_url": str(link["short_url"]),
            "status": "created",
        }
        await gateway.update_payment_link(link_id, changes)
        detail = await _detail(gateway, rep_id, workspace_id)
    except RazorpayConfigurationError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except RazorpayRequestError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    logger.info(
        "Sales payment link created link_id=%s workspace_id=%s plan=%s rep=%s",
        link_id,
        workspace_id,
        plan.key,
        rep_id,
    )
    return SalesPaymentLinkResponse(
        link=SalesPaymentLink(
            **{**record, **changes},
            created_at=datetime.now(UTC).isoformat(),
            sold_by_me=True,
        ),
        client=detail,
    )


async def _rep_link(
    gateway: SupabaseGateway, rep_id: str, workspace_id: str, link_id: str
) -> dict[str, Any]:
    await gateway.sales_client_detail(rep_id, workspace_id)
    row = await gateway.payment_link_record(link_id)
    if str(row.get("workspace_id")) != workspace_id:
        raise SupabaseGatewayError("This payment link was not found.")
    return row


@router.post(
    "/clients/{workspace_id}/payment-links/{link_id}/refresh",
    response_model=SalesClientDetail,
)
async def refresh_client_payment_link(
    workspace_id: str,
    link_id: str,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesClientDetail:
    """Check Razorpay for the latest status (fallback if a webhook was missed)."""
    gateway = SupabaseGateway(settings)
    try:
        user, _ = await _rep(gateway, authorization)
        rep_id = str(user["id"])
        row = await _rep_link(gateway, rep_id, workspace_id, link_id)
        await _sync_link_status(gateway, RazorpayClient(settings), row)
        return await _detail(gateway, rep_id, workspace_id)
    except RazorpayConfigurationError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except RazorpayRequestError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc


@router.post(
    "/clients/{workspace_id}/payment-links/{link_id}/cancel",
    response_model=SalesClientDetail,
)
async def cancel_client_payment_link(
    workspace_id: str,
    link_id: str,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesClientDetail:
    gateway = SupabaseGateway(settings)
    try:
        user, _ = await _rep(gateway, authorization)
        rep_id = str(user["id"])
        row = await _rep_link(gateway, rep_id, workspace_id, link_id)
        if str(row.get("sales_rep_id") or "") != rep_id:
            raise SupabaseGatewayError("You can only cancel links you sent.")
        if row.get("status") != "created" or not row.get("provider_link_id"):
            raise SupabaseGatewayError("Only an unpaid, active link can be cancelled.")
        await RazorpayClient(settings).cancel_payment_link(str(row["provider_link_id"]))
        await gateway.update_payment_link(link_id, {"status": "cancelled"})
        return await _detail(gateway, rep_id, workspace_id)
    except RazorpayConfigurationError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    except RazorpayRequestError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc


# --- Platform admin: reps, commission, payouts ------------------------------


async def _report_for(gateway: SupabaseGateway, user_id: str) -> SalesRepReport:
    for row in await gateway.admin_sales_report():
        if str(row.get("user_id")) == user_id:
            return SalesRepReport(**row)
    raise SupabaseGatewayError("This sales rep was not found.")


@admin_router.get("/reps", response_model=SalesRepListResponse)
async def list_sales_reps(
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesRepListResponse:
    gateway = SupabaseGateway(settings)
    try:
        await _admin(gateway, authorization, settings)
        rows = await gateway.admin_sales_report()
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesRepListResponse(reps=rows)


@admin_router.post("/reps", response_model=SalesRepResponse)
async def add_sales_rep(
    request: SalesRepCreateRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesRepResponse:
    """Give an existing ChanaX account sales access, or create its login."""
    gateway = SupabaseGateway(settings)
    try:
        admin = await _admin(gateway, authorization, settings)
        account = await gateway.find_account(request.phone, request.email)
        created = False
        if account:
            if account.get("account_type") == "ca":
                raise SupabaseGatewayError(
                    "This is a CA partner account. Use a different login for sales."
                )
            user_id = str(account["user_id"])
        else:
            if not request.phone:
                raise SupabaseGatewayError(
                    "No ChanaX account uses this email. Enter the rep's mobile "
                    "number to create their login."
                )
            new_user = await gateway.create_auth_user(
                phone=request.phone, email=request.email, full_name=request.full_name
            )
            user_id = str(new_user["id"])
            created = True
        await gateway.admin_save_sales_rep(
            user_id=user_id,
            full_name=request.full_name,
            commission_percent=request.commission_percent,
            active=True,
            actor_user_id=str(admin["id"]),
        )
        rep = await _report_for(gateway, user_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    sign_in = f"+{request.phone}" if request.phone else request.email
    return SalesRepResponse(
        rep=rep,
        message=(
            f"{request.full_name} can now sign in with {sign_in} and open the "
            "Sales portal."
            if created
            else f"{request.full_name} now has sales access with their existing login."
        ),
    )


@admin_router.patch("/reps/{user_id}", response_model=SalesRepResponse)
async def update_sales_rep(
    user_id: str,
    request: SalesRepUpdateRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesRepResponse:
    """Change commission (applies to links sent from now on) or switch access."""
    gateway = SupabaseGateway(settings)
    try:
        admin = await _admin(gateway, authorization, settings)
        if not await gateway.sales_rep_profile(user_id):
            raise SupabaseGatewayError("This sales rep was not found.")
        await gateway.admin_save_sales_rep(
            user_id=user_id,
            full_name=request.full_name,
            commission_percent=request.commission_percent,
            active=request.active,
            actor_user_id=str(admin["id"]),
        )
        rep = await _report_for(gateway, user_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesRepResponse(rep=rep, message="Sales rep updated.")


@admin_router.post("/reps/{user_id}/payouts", response_model=SalesRepResponse)
async def record_sales_payout(
    user_id: str,
    request: SalesPayoutRequest,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesRepResponse:
    gateway = SupabaseGateway(settings)
    try:
        admin = await _admin(gateway, authorization, settings)
        await gateway.admin_record_sales_payout(
            rep_id=user_id,
            amount_paise=request.amount_paise,
            note=request.note.strip(),
            paid_on=request.paid_on,
            actor_user_id=str(admin["id"]),
        )
        rep = await _report_for(gateway, user_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesRepResponse(rep=rep, message="Commission payout recorded.")


@admin_router.get("/reps/{user_id}/clients", response_model=SalesClientListResponse)
async def sales_rep_clients(
    user_id: str,
    authorization: Annotated[str, Header()],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SalesClientListResponse:
    gateway = SupabaseGateway(settings)
    try:
        await _admin(gateway, authorization, settings)
        rows = await gateway.sales_clients(user_id)
    except SupabaseGatewayError as exc:
        raise _http_error(exc) from exc
    return SalesClientListResponse(clients=rows)
