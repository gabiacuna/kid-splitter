from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, EmailStr


def _normalize_email(value):
    return value.strip().lower() if isinstance(value, str) else value


NormalizedEmail = Annotated[EmailStr, BeforeValidator(_normalize_email)]

GrantableRole = Literal["editor", "commenter", "viewer"]


class MemberOut(BaseModel):
    teacher_id:   str
    email:        str
    display_name: str | None = None
    school_name:  str
    role:       Literal["owner", "editor", "commenter", "viewer"]
    joined_at:  datetime


class MemberRoleUpdate(BaseModel):
    role: GrantableRole


class TransferIn(BaseModel):
    teacher_id: str


class InviteCreate(BaseModel):
    email: NormalizedEmail
    role:  GrantableRole


class InviteOut(BaseModel):
    id:         str
    email:      str
    role:       GrantableRole
    created_at: datetime
    expires_at: datetime


class CreatedInviteOut(InviteOut):
    invite_url: str


class InvitePreviewOut(BaseModel):
    cohort_id:     str
    cohort_name:   str
    cohort_year:   int | None
    inviter_email: str | None
    inviter_display_name: str | None = None
    inviter_school: str | None
    role:          GrantableRole
    email_hint:    str
    email_matches: bool
    status:        Literal["pending", "expired", "accepted", "revoked"]


class InviteAcceptOut(BaseModel):
    cohort_id: str
    role:      Literal["owner", "editor", "commenter", "viewer"]
