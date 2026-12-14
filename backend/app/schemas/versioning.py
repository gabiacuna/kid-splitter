from pydantic import BaseModel


class UpdatedByOut(BaseModel):
    """The teacher who made the last write to a row."""
    teacher_id:   str
    email:        str
    display_name: str | None = None
