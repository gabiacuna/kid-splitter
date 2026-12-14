from typing import Literal

from pydantic import BaseModel, field_validator, model_validator

from .auth import clean_display_name


class CohortPlanItem(BaseModel):
    cohort_id:        str
    name:             str
    outcome:          Literal["transfer", "delete"]
    transfer_to_email: str | None = None
    transfer_to_display_name: str | None = None


class AccountSummary(BaseModel):
    """cohorts/students/solutions/share_links count only what deleting the account removes."""
    cohorts:            int
    students:           int
    solutions:          int
    share_links:        int
    cohort_plan:        list[CohortPlanItem]
    shared_memberships: int


class UpdateAccountRequest(BaseModel):
    """Only the fields given change; at least one is required. Clients that send school_name
    alone keep working."""
    school_name:  str | None = None
    display_name: str | None = None

    @field_validator("school_name")
    @classmethod
    def school_name_clean(cls, v: str | None) -> str | None:
        if v is None:
            return v
        v = v.strip()
        if not v:
            raise ValueError("school_name is required")
        if len(v) > 200:
            raise ValueError("school_name too long")
        return v

    @field_validator("display_name")
    @classmethod
    def display_name_clean(cls, v: str | None) -> str | None:
        return None if v is None else clean_display_name(v)

    @model_validator(mode="after")
    def at_least_one(self):
        if self.school_name is None and self.display_name is None:
            raise ValueError("nothing to update")
        return self


class DeleteAccountRequest(BaseModel):
    password: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password:     str

    @field_validator("new_password")
    @classmethod
    def password_strength(cls, v: str) -> str:
        if len(v) < 8:
            raise ValueError("Password must be at least 8 characters")
        return v

