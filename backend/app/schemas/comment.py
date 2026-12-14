"""Comment threads: request bodies and response shapes (spec: phase 5, "Comments API").

Bodies are plain text (rendered as text by the frontend, never as HTML) and stripped before the
length check. Suggestions are validated against the rule they target, by the router.
"""
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .constraint import BinaryConstraintOut, BINARY_TYPES, UnaryConstraintOut

TargetType = Literal["cohort", "student", "binary", "unary", "solution"]
CommentBody = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
WeightField = Annotated[float, Field(ge=0.1, le=10.0)]


class BinarySuggestion(BaseModel):
    """Only the fields a binary rule's update takes, and at least one of them."""
    model_config = ConfigDict(extra="forbid")

    type:    BINARY_TYPES | None = None
    is_hard: bool | None = None
    weight:  WeightField | None = None

    @model_validator(mode="after")
    def at_least_one(self):
        if not self.model_dump(exclude_none=True):
            raise ValueError("a suggestion needs at least one field")
        return self


class UnarySuggestion(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_hard:   bool | None = None
    weight:    WeightField | None = None
    parameter: Annotated[int, Field(ge=0)] | None = None

    @model_validator(mode="after")
    def at_least_one(self):
        if not self.model_dump(exclude_none=True):
            raise ValueError("a suggestion needs at least one field")
        return self


class CommentCreate(BaseModel):
    target_type: TargetType
    target_id:   str | None = None
    parent_id:   str | None = None
    body:        CommentBody
    mention_ids: list[str] = []
    suggestion:  dict[str, Any] | None = None


class CommentPatch(BaseModel):
    """Either an edit (body and/or mention_ids) or a resolve/reopen (resolved), not both."""
    body:        CommentBody | None = None
    mention_ids: list[str] | None = None
    resolved:    bool | None = None


class PersonOut(BaseModel):
    teacher_id:   str
    email:        str
    display_name: str | None = None


class CommentOut(BaseModel):
    id:               str
    cohort_id:        str
    target_type:      str
    target_id:        str | None
    target_label:     str | None
    target_deleted:   bool
    parent_id:        str | None
    author:           PersonOut | None
    body:             str
    mentions:         list[PersonOut]
    suggestion:       dict[str, Any] | None
    suggestion_status: Literal["applied", "dismissed"] | None
    resolved_at:      datetime | None
    resolved_by:      PersonOut | None
    created_at:       datetime
    edited_at:        datetime | None
    deleted:          bool


class ThreadOut(CommentOut):
    replies: list[CommentOut]


class SummaryOut(BaseModel):
    open:            int
    by_target:       dict[str, int]
    unread:          int
    unread_mentions: int


class SuggestionApplyOut(BaseModel):
    comment:    CommentOut
    constraint: BinaryConstraintOut | UnaryConstraintOut
