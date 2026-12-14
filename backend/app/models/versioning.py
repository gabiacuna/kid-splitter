"""Row version and last editor, shared by the rows two people can edit at once.

The database owns both columns (migration 006): a BEFORE UPDATE trigger bumps `version`, so
the ORM must re-read it after every flush (server_onupdate). Routers always refresh after
commit, so the value is loaded before it is serialised.

`updated_by` is eager-loaded (lazy="joined") so list endpoints get the editor's email in the
same query, without one lookup per row.
"""
from sqlalchemy import Integer, String, ForeignKey, FetchedValue
from sqlalchemy.orm import Mapped, declared_attr, mapped_column, relationship


class Versioned:
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default="1", server_onupdate=FetchedValue()
    )

    @declared_attr
    def updated_by_id(cls) -> Mapped[str | None]:
        return mapped_column(
            "updated_by", String, ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True
        )

    @declared_attr
    def updated_by_teacher(cls):
        return relationship("Teacher", lazy="joined")

    @property
    def updated_by(self) -> dict[str, str] | None:
        teacher = self.updated_by_teacher
        if teacher is None:
            return None
        return {"teacher_id": teacher.id, "email": teacher.email, "display_name": teacher.display_name}
