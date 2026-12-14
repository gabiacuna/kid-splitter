import unicodedata
from typing import Annotated, Optional

from pydantic import AfterValidator, BaseModel, EmailStr, field_validator

# Supabase stores emails lowercased; the local profile must use the same key.
Email = Annotated[EmailStr, AfterValidator(lambda v: v.lower())]

DISPLAY_NAME_MAX = 40


def clean_display_name(v: str) -> str:
    """A teacher's name tag: stripped, 1-40 characters, plain text. Control and format
    characters (line breaks, tabs, bidi overrides) are refused, so a name can't break a
    line or reorder the text around it."""
    v = v.strip()
    if not v:
        raise ValueError("display_name is required")
    if len(v) > DISPLAY_NAME_MAX:
        raise ValueError(f"display_name must be at most {DISPLAY_NAME_MAX} characters")
    if any(unicodedata.category(ch).startswith("C") or unicodedata.category(ch) in ("Zl", "Zp") for ch in v):
        raise ValueError("display_name must be plain text")
    return v


class RegisterRequest(BaseModel):
    email:        Email
    password:     str
    school_name:  str
    display_name: str

    @field_validator("password")
    @classmethod
    def password_strength(cls, v: str) -> str:
        if len(v) < 8:
            raise ValueError("Password must be at least 8 characters")
        if len(v) > 256:
            raise ValueError("Password must be at most 256 characters")
        return v

    @field_validator("school_name")
    @classmethod
    def school_name_clean(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("school_name is required")
        if len(v) > 200:
            raise ValueError("school_name too long")
        return v

    @field_validator("display_name")
    @classmethod
    def display_name_clean(cls, v: str) -> str:
        return clean_display_name(v)


class ResendRequest(BaseModel):
    email: Email


class ForgotPasswordRequest(BaseModel):
    email: Email


class ResetPasswordRequest(BaseModel):
    access_token: str
    new_password: str

    @field_validator("access_token")
    @classmethod
    def token_shape(cls, v: str) -> str:
        if not v or len(v) > 4096:
            raise ValueError("invalid token")
        return v

    @field_validator("new_password")
    @classmethod
    def password_strength(cls, v: str) -> str:
        if len(v) < 8:
            raise ValueError("Password must be at least 8 characters")
        if len(v) > 256:
            raise ValueError("Password must be at most 256 characters")
        return v


class LoginRequest(BaseModel):
    email:    Email
    password: str

    @field_validator("password")
    @classmethod
    def password_size(cls, v: str) -> str:
        if not v or len(v) > 256:
            raise ValueError("invalid password")
        return v


class TeacherOut(BaseModel):
    id:           str
    email:        str
    school_name:  str
    display_name: str | None = None

    model_config = {"from_attributes": True}


class AuthResponse(BaseModel):
    teacher: TeacherOut


class RegisterResponse(BaseModel):
    # True when Supabase sent a confirmation email (no session yet); False when the
    # account is usable immediately and auth cookies were set.
    needs_confirmation: bool
    # Only set when the account is usable now. Otherwise the profile is created at the
    # first login, once the email has been confirmed.
    teacher: Optional[TeacherOut] = None


class RealtimeTokenOut(BaseModel):
    """What the browser needs to join the cohort's private Realtime channels. The token stays in
    memory on the client; it is the same token the access_token cookie carries."""
    access_token:   str
    expires_at:     int   # unix seconds, from the token's exp claim
    supabase_url:   str
    publishable_key: str
