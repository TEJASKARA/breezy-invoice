import re
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from app.schemas.admin import UUID_PATTERN
from app.schemas.documents import normalize_phone_number

EMAIL_PATTERN = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
StandardPlanKey = Literal["monthly", "quarterly", "annual", "three_year"]
ClientUserRole = Literal["admin", "hr", "accountant", "viewer"]


def _clean_name(value: str) -> str:
    value = " ".join(value.split())
    if not value or any(ord(char) < 32 for char in value):
        raise ValueError("Enter a valid name.")
    return value


def _clean_email(value: str | None) -> str | None:
    value = (value or "").strip().lower()
    if not value:
        return None
    if not EMAIL_PATTERN.fullmatch(value):
        raise ValueError("Enter a valid email address.")
    return value


def _clean_phone(value: str | None) -> str | None:
    value = (value or "").strip()
    if not value:
        return None
    try:
        return normalize_phone_number(value)
    except ValueError as exc:
        raise ValueError(
            "Enter the mobile number with its country code, e.g. +91 98765 43210."
        ) from exc


class SalesPlan(BaseModel):
    key: StandardPlanKey
    name: str
    base_amount_paise: int
    gst_amount_paise: int
    amount_paise: int
    credits: int
    duration_months: int


class SalesMeResponse(BaseModel):
    is_sales_rep: bool
    active: bool = False
    full_name: str = ""
    email: str | None = None
    phone: str | None = None
    commission_percent: float = 0
    plans: list[SalesPlan] = Field(default_factory=list)


class SalesClientCreateRequest(BaseModel):
    full_name: str = Field(min_length=1, max_length=120)
    phone: str = Field(min_length=10, max_length=20)
    email: str | None = Field(default=None, max_length=320)

    @field_validator("full_name")
    @classmethod
    def valid_name(cls, value: str) -> str:
        return _clean_name(value)

    @field_validator("email")
    @classmethod
    def valid_email(cls, value: str | None) -> str | None:
        return _clean_email(value)

    @field_validator("phone")
    @classmethod
    def valid_phone(cls, value: str) -> str:
        phone = _clean_phone(value)
        if not phone:
            raise ValueError("Enter the owner's mobile number.")
        return phone


class SalesClientSummary(BaseModel):
    workspace_id: str
    workspace_name: str | None = None
    subscription_code: str | None = None
    workspace_status: str | None = None
    owner_name: str | None = None
    owner_email: str | None = None
    owner_phone: str | None = None
    last_sign_in_at: str | None = None
    setup_completed: bool = False
    firm_name: str | None = None
    gstin: str | None = None
    plan_key: str | None = None
    subscription_status: str | None = None
    current_period_ends_at: str | None = None
    credits_remaining: int = 0
    paid_total_paise: int = 0
    linked_at: str | None = None


class SalesClientMember(BaseModel):
    user_id: str
    full_name: str | None = None
    email: str | None = None
    phone: str | None = None
    role: str
    status: str
    joined_at: str | None = None


class SalesClientInvitation(BaseModel):
    id: str
    email: str
    role: str
    expires_at: str | None = None
    created_at: str | None = None


class SalesPaymentLink(BaseModel):
    id: str
    plan_key: str | None = None
    description: str
    amount_paise: int
    base_amount_paise: int
    gst_amount_paise: int
    credits: int
    duration_months: int
    short_url: str | None = None
    status: str
    paid_at: str | None = None
    created_at: str | None = None
    sold_by_me: bool = False


class SalesPayment(BaseModel):
    id: str
    plan_key: str
    amount_paise: int
    credits: int
    duration_months: int
    status: str
    refunded_paise: int = 0
    paid_at: str | None = None
    created_at: str | None = None


class SalesClientDetail(SalesClientSummary):
    members: list[SalesClientMember] = Field(default_factory=list)
    invitations: list[SalesClientInvitation] = Field(default_factory=list)
    payment_links: list[SalesPaymentLink] = Field(default_factory=list)
    payments: list[SalesPayment] = Field(default_factory=list)


class SalesClientListResponse(BaseModel):
    clients: list[SalesClientSummary]


class SalesClientCreateResponse(BaseModel):
    client: SalesClientDetail
    message: str


class SalesSetupRequest(BaseModel):
    entity_id: str = Field(pattern=UUID_PATTERN)
    setup: dict[str, Any]
    entity: dict[str, Any]
    notify_user: bool = True


class SalesSetupResponse(BaseModel):
    message: str
    gst_verified: bool = False
    email_sent: bool = False
    client: SalesClientDetail


class SalesUserRequest(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    role: ClientUserRole

    @field_validator("email")
    @classmethod
    def valid_email(cls, value: str) -> str:
        email = _clean_email(value)
        if not email:
            raise ValueError("Enter the user's email address.")
        return email


class SalesUserResponse(BaseModel):
    kind: Literal["member", "invitation"]
    email: str
    email_sent: bool
    message: str
    client: SalesClientDetail


class SalesPaymentLinkRequest(BaseModel):
    plan_key: StandardPlanKey
    notify_customer: bool = True


class SalesPaymentLinkResponse(BaseModel):
    link: SalesPaymentLink
    client: SalesClientDetail


# --- Platform admin: managing reps -------------------------------------------


class SalesPayout(BaseModel):
    id: str
    amount_paise: int
    note: str = ""
    paid_on: str
    created_at: str | None = None


class SalesRepReport(BaseModel):
    user_id: str
    full_name: str = ""
    email: str | None = None
    phone: str | None = None
    commission_percent: float
    active: bool
    created_at: str | None = None
    clients: int = 0
    paid_sales: int = 0
    sales_base_paise: int = 0
    sales_total_paise: int = 0
    commission_earned_paise: int = 0
    commission_paid_paise: int = 0
    commission_owed_paise: int = 0
    payouts: list[SalesPayout] = Field(default_factory=list)


class SalesRepListResponse(BaseModel):
    reps: list[SalesRepReport]


class SalesRepCreateRequest(BaseModel):
    full_name: str = Field(min_length=1, max_length=120)
    phone: str | None = Field(default=None, max_length=20)
    email: str | None = Field(default=None, max_length=320)
    commission_percent: float = Field(ge=0, le=100)

    @field_validator("full_name")
    @classmethod
    def valid_name(cls, value: str) -> str:
        return _clean_name(value)

    @field_validator("email")
    @classmethod
    def valid_email(cls, value: str | None) -> str | None:
        return _clean_email(value)

    @field_validator("phone")
    @classmethod
    def valid_phone(cls, value: str | None) -> str | None:
        return _clean_phone(value)

    @model_validator(mode="after")
    def phone_or_email(self) -> "SalesRepCreateRequest":
        if not self.phone and not self.email:
            raise ValueError("Enter the sales rep's mobile number or email.")
        return self


class SalesRepUpdateRequest(BaseModel):
    commission_percent: float = Field(ge=0, le=100)
    active: bool
    full_name: str = Field(default="", max_length=120)


class SalesRepResponse(BaseModel):
    rep: SalesRepReport
    message: str


class SalesPayoutRequest(BaseModel):
    amount_paise: int = Field(ge=1, le=100_000_000)
    note: str = Field(default="", max_length=300)
    paid_on: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
