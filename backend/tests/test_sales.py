from unittest.mock import AsyncMock

import pytest
from fastapi import status
from fastapi.testclient import TestClient

from app.api.routes import admin as admin_routes
from app.core.config import Settings, get_settings
from app.main import app
from app.services.razorpay import BILLING_PLANS, RazorpayClient
from app.services.supabase_gateway import SupabaseGateway, SupabaseGatewayError

WORKSPACE = "00000000-0000-0000-0000-00000000c0c0"
REP = {"id": "rep-1", "email": "rep@chanax.in"}
REP_PROFILE = {
    "user_id": "rep-1",
    "full_name": "Rep One",
    "commission_percent": 10,
    "active": True,
}
CLIENT = {
    "workspace_id": WORKSPACE,
    "workspace_name": "Ravi",
    "subscription_code": "ABC123",
    "workspace_status": "active",
    "owner_name": "Ravi",
    "owner_email": "ravi@vendor.in",
    "owner_phone": "+919811111111",
    "setup_completed": True,
    "firm_name": "Ravi Traders",
    "credits_remaining": 20,
    "paid_total_paise": 0,
    "members": [],
    "invitations": [],
    "payment_links": [],
    "payments": [],
}
HEADERS = {"Authorization": "Bearer t"}


@pytest.fixture
def rep_client(monkeypatch):
    app.dependency_overrides[get_settings] = lambda: Settings(_env_file=None)
    monkeypatch.setattr(
        SupabaseGateway, "authenticated_user", AsyncMock(return_value=REP)
    )
    monkeypatch.setattr(
        SupabaseGateway, "sales_rep_profile", AsyncMock(return_value=REP_PROFILE)
    )
    monkeypatch.setattr(
        SupabaseGateway, "sales_client_detail", AsyncMock(return_value=CLIENT)
    )
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_me_lists_standard_plans_for_reps(rep_client) -> None:
    response = rep_client.get("/api/v1/sales/me", headers=HEADERS)
    assert response.status_code == 200
    body = response.json()
    assert body["is_sales_rep"] and body["commission_percent"] == 10
    assert [plan["key"] for plan in body["plans"]] == [
        "monthly",
        "quarterly",
        "annual",
        "three_year",
    ]
    assert body["plans"][2]["amount_paise"] == BILLING_PLANS["annual"].amount_paise


def test_me_for_a_normal_user_is_not_an_error(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway, "sales_rep_profile", AsyncMock(return_value=None)
    )
    response = rep_client.get("/api/v1/sales/me", headers=HEADERS)
    assert response.status_code == 200
    assert response.json() == {
        "is_sales_rep": False,
        "active": False,
        "full_name": "",
        "email": None,
        "phone": None,
        "commission_percent": 0,
        "plans": [],
    }


def test_non_rep_cannot_list_clients(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway, "sales_rep_profile", AsyncMock(return_value=None)
    )
    response = rep_client.get("/api/v1/sales/clients", headers=HEADERS)
    assert response.status_code == status.HTTP_403_FORBIDDEN


def test_inactive_rep_is_refused(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "sales_rep_profile",
        AsyncMock(return_value={**REP_PROFILE, "active": False}),
    )
    response = rep_client.get("/api/v1/sales/clients", headers=HEADERS)
    assert response.status_code == status.HTTP_403_FORBIDDEN
    assert "switched off" in response.json()["detail"]


def test_create_client_makes_login_and_links_it(rep_client, monkeypatch) -> None:
    find = AsyncMock(side_effect=[None, {"user_id": "u1", "workspace_id": WORKSPACE}])
    create = AsyncMock(return_value={"id": "u1"})
    link = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "find_account", find)
    monkeypatch.setattr(SupabaseGateway, "create_auth_user", create)
    monkeypatch.setattr(SupabaseGateway, "sales_link_client", link)
    response = rep_client.post(
        "/api/v1/sales/clients",
        json={
            "full_name": " Ravi  Kumar ",
            "phone": "98111 11111",
            "email": "Ravi@Vendor.in",
        },
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    create.assert_awaited_once_with(
        phone="919811111111", email="ravi@vendor.in", full_name="Ravi Kumar"
    )
    link.assert_awaited_once_with("rep-1", WORKSPACE)
    assert response.json()["client"]["workspace_id"] == WORKSPACE
    assert "+919811111111" in response.json()["message"]


def test_create_client_refuses_an_existing_account(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "find_account",
        AsyncMock(return_value={"user_id": "u9", "matched_by": "phone"}),
    )
    create = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "create_auth_user", create)
    response = rep_client.post(
        "/api/v1/sales/clients",
        json={"full_name": "Ravi", "phone": "+919811111111"},
        headers=HEADERS,
    )
    assert response.status_code == status.HTTP_409_CONFLICT
    assert "mobile number" in response.json()["detail"]
    create.assert_not_awaited()


def test_create_client_validates_phone(rep_client) -> None:
    response = rep_client.post(
        "/api/v1/sales/clients",
        json={"full_name": "Ravi", "phone": "12345abcde"},
        headers=HEADERS,
    )
    assert response.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY


def test_other_reps_client_is_404(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "sales_client_detail",
        AsyncMock(
            side_effect=SupabaseGatewayError(
                "This client was not found in your accounts."
            )
        ),
    )
    response = rep_client.get(f"/api/v1/sales/clients/{WORKSPACE}", headers=HEADERS)
    assert response.status_code == status.HTTP_404_NOT_FOUND


def test_setup_is_recorded_against_the_rep(rep_client, monkeypatch) -> None:
    complete = AsyncMock(return_value={"email": "", "full_name": "Ravi"})
    monkeypatch.setattr(SupabaseGateway, "admin_complete_setup", complete)
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/setup",
        json={
            "entity_id": "00000000-0000-0000-0000-0000000000e1",
            "setup": {
                "firmName": "Ravi Traders",
                "hasGstin": False,
                "accountType": "ca",
            },
            "entity": {"companyName": "Ravi Traders"},
        },
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    kwargs = complete.await_args.kwargs
    assert kwargs["actor_user_id"] == "rep-1"
    assert kwargs["setup"]["accountType"] == "founder"
    assert kwargs["setup"]["gstin"] == ""


def test_new_user_gets_invitation_email(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "sales_invite_user",
        AsyncMock(return_value={"kind": "invitation", "email": "staff@vendor.in"}),
    )
    send = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "send_auth_invitation", send)
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/users",
        json={"email": "Staff@Vendor.in", "role": "accountant"},
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    assert response.json()["email_sent"] is True
    assert send.await_args.args[0] == "staff@vendor.in"


def test_failed_invitation_email_revokes_it(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "sales_invite_user",
        AsyncMock(return_value={"kind": "invitation", "email": "staff@vendor.in"}),
    )
    monkeypatch.setattr(
        SupabaseGateway,
        "send_auth_invitation",
        AsyncMock(side_effect=SupabaseGatewayError("SMTP down")),
    )
    revoke = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "sales_revoke_invitation", revoke)
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/users",
        json={"email": "staff@vendor.in", "role": "viewer"},
        headers=HEADERS,
    )
    assert response.status_code == 400
    revoke.assert_awaited_once_with(WORKSPACE, "staff@vendor.in")


def test_owner_role_cannot_be_given(rep_client) -> None:
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/users",
        json={"email": "staff@vendor.in", "role": "owner"},
        headers=HEADERS,
    )
    assert response.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY


def test_payment_link_uses_the_standard_plan_price(rep_client, monkeypatch) -> None:
    record = AsyncMock()
    update = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "create_payment_link_record", record)
    monkeypatch.setattr(SupabaseGateway, "update_payment_link", update)
    razorpay = AsyncMock(
        return_value={"id": "plink_1", "short_url": "https://rzp.io/i/x"}
    )
    monkeypatch.setattr(RazorpayClient, "create_payment_link", razorpay)
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/payment-links",
        json={"plan_key": "annual"},
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    plan = BILLING_PLANS["annual"]
    saved = record.await_args.args[0]
    assert saved["amount_paise"] == plan.amount_paise
    assert saved["base_amount_paise"] == plan.base_amount_paise
    assert saved["credits"] == plan.credits and saved["duration_months"] == 12
    assert saved["sales_rep_id"] == "rep-1" and saved["plan_key"] == "annual"
    assert saved["commission_percent"] == 10
    assert razorpay.await_args.kwargs["amount_paise"] == plan.amount_paise
    assert razorpay.await_args.kwargs["customer"]["contact"] == "+919811111111"
    assert response.json()["link"]["short_url"] == "https://rzp.io/i/x"


def test_payment_link_rejects_custom_plans(rep_client) -> None:
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/payment-links",
        json={"plan_key": "custom_annual"},
        headers=HEADERS,
    )
    assert response.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY


def test_payment_link_needs_completed_setup(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "sales_client_detail",
        AsyncMock(return_value={**CLIENT, "setup_completed": False}),
    )
    record = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "create_payment_link_record", record)
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/payment-links",
        json={"plan_key": "monthly"},
        headers=HEADERS,
    )
    assert response.status_code == 400
    record.assert_not_awaited()


def test_rep_cannot_cancel_someone_elses_link(rep_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "payment_link_record",
        AsyncMock(
            return_value={
                "id": "l1",
                "workspace_id": WORKSPACE,
                "sales_rep_id": None,
                "status": "created",
                "provider_link_id": "plink_9",
            }
        ),
    )
    cancel = AsyncMock()
    monkeypatch.setattr(RazorpayClient, "cancel_payment_link", cancel)
    response = rep_client.post(
        f"/api/v1/sales/clients/{WORKSPACE}/payment-links/l1/cancel", headers=HEADERS
    )
    assert response.status_code == 400
    cancel.assert_not_awaited()


# --- Platform admin ----------------------------------------------------------

REPORT_ROW = {
    "user_id": "rep-1",
    "full_name": "Rep One",
    "commission_percent": 10,
    "active": True,
    "clients": 1,
    "paid_sales": 1,
    "commission_earned_paise": 14990,
    "commission_paid_paise": 0,
    "commission_owed_paise": 14990,
    "payouts": [],
}


@pytest.fixture
def admin_client(monkeypatch):
    app.dependency_overrides[get_settings] = lambda: Settings(_env_file=None)
    monkeypatch.setattr(
        SupabaseGateway,
        "authenticated_user",
        AsyncMock(return_value={"id": "admin-1", "email": "admin@chanax.in"}),
    )
    monkeypatch.setattr(admin_routes, "_require_platform_admin", lambda *_: None)
    monkeypatch.setattr(
        SupabaseGateway, "admin_sales_report", AsyncMock(return_value=[REPORT_ROW])
    )
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_sales_admin_requires_platform_admin(monkeypatch) -> None:
    app.dependency_overrides[get_settings] = lambda: Settings(_env_file=None)
    monkeypatch.setattr(
        SupabaseGateway, "authenticated_user", AsyncMock(return_value=REP)
    )
    try:
        response = TestClient(app).get("/api/v1/admin/sales/reps", headers=HEADERS)
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == status.HTTP_403_FORBIDDEN


def test_admin_adds_rep_with_new_login(admin_client, monkeypatch) -> None:
    monkeypatch.setattr(SupabaseGateway, "find_account", AsyncMock(return_value=None))
    create = AsyncMock(return_value={"id": "rep-1"})
    save = AsyncMock(return_value=REP_PROFILE)
    monkeypatch.setattr(SupabaseGateway, "create_auth_user", create)
    monkeypatch.setattr(SupabaseGateway, "admin_save_sales_rep", save)
    response = admin_client.post(
        "/api/v1/admin/sales/reps",
        json={
            "full_name": "Rep One",
            "phone": "+91 98000 00001",
            "commission_percent": 10,
        },
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    create.assert_awaited_once_with(
        phone="919800000001", email=None, full_name="Rep One"
    )
    assert save.await_args.kwargs["user_id"] == "rep-1"
    assert save.await_args.kwargs["actor_user_id"] == "admin-1"
    assert response.json()["rep"]["commission_owed_paise"] == 14990


def test_admin_promotes_existing_account(admin_client, monkeypatch) -> None:
    monkeypatch.setattr(
        SupabaseGateway,
        "find_account",
        AsyncMock(return_value={"user_id": "rep-1", "account_type": "founder"}),
    )
    create = AsyncMock()
    monkeypatch.setattr(SupabaseGateway, "create_auth_user", create)
    monkeypatch.setattr(
        SupabaseGateway, "admin_save_sales_rep", AsyncMock(return_value=REP_PROFILE)
    )
    response = admin_client.post(
        "/api/v1/admin/sales/reps",
        json={
            "full_name": "Rep One",
            "email": "rep@chanax.in",
            "commission_percent": 7.5,
        },
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    create.assert_not_awaited()
    assert "existing login" in response.json()["message"]


def test_admin_rep_needs_phone_or_email(admin_client) -> None:
    response = admin_client.post(
        "/api/v1/admin/sales/reps",
        json={"full_name": "Rep One", "commission_percent": 10},
        headers=HEADERS,
    )
    assert response.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY


def test_commission_over_100_is_rejected(admin_client) -> None:
    response = admin_client.patch(
        "/api/v1/admin/sales/reps/rep-1",
        json={"commission_percent": 101, "active": True},
        headers=HEADERS,
    )
    assert response.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY


def test_admin_records_payout(admin_client, monkeypatch) -> None:
    payout = AsyncMock(return_value={"id": "p1"})
    monkeypatch.setattr(SupabaseGateway, "admin_record_sales_payout", payout)
    response = admin_client.post(
        "/api/v1/admin/sales/reps/rep-1/payouts",
        json={"amount_paise": 10000, "note": " November ", "paid_on": "2026-12-01"},
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    assert payout.await_args.kwargs == {
        "rep_id": "rep-1",
        "amount_paise": 10000,
        "note": "November",
        "paid_on": "2026-12-01",
        "actor_user_id": "admin-1",
    }
