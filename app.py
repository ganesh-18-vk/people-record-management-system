import csv
import io
import os
import secrets
import uuid
from datetime import date, datetime, timezone
from functools import wraps
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from flask import Flask, abort, flash, redirect, render_template, request, send_file, url_for
from flask_login import LoginManager, UserMixin, current_user, login_required, login_user, logout_user
from flask_sqlalchemy import SQLAlchemy
from flask_wtf.csrf import CSRFProtect
from sqlalchemy import inspect, or_, text
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.utils import secure_filename

db = SQLAlchemy()
login_manager = LoginManager()
csrf = CSRFProtect()

ALLOWED_EXTENSIONS = {"pdf", "png", "jpg", "jpeg"}
PAYMENT_PROOF_EXTENSIONS = {"pdf", "jpg", "jpeg", "png"}
MAX_FILE_SIZE = 20 * 1024 * 1024
MIN_PASSWORD_LENGTH = 6
MAX_PEOPLE_PER_RECORD = 10

ROOMS_BY_FLOOR = [
    ("First Floor", [str(n) for n in range(101, 111)]),
    ("Second Floor", [str(n) for n in range(201, 211)]),
]
VALID_ROOMS = {room for _, rooms in ROOMS_BY_FLOOR for room in rooms}


def utcnow():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def load_env_file(env_path):
    """Load simple KEY=VALUE entries from a .env file without overriding existing env vars."""
    path = Path(env_path)
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    password_hash = db.Column(db.String(255), nullable=False)
    is_admin = db.Column(db.Boolean, default=False, nullable=False)
    active = db.Column(db.Boolean, default=True, nullable=False)

    def set_password(self, password):
        self.password_hash = generate_password_hash(password)

    def check_password(self, password):
        return check_password_hash(self.password_hash, password)

    @property
    def is_active(self):
        return self.active


class Person(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(160), nullable=False, index=True)
    phone = db.Column(db.String(25), nullable=False, index=True)
    aadhaar_encrypted = db.Column(db.Text, nullable=True)
    aadhaar_last4 = db.Column(db.String(4), nullable=True)
    address = db.Column(db.Text, nullable=True)
    date_of_birth = db.Column(db.Date, nullable=True)
    notes = db.Column(db.Text, nullable=True)
    payment_done = db.Column(db.Boolean, default=False, nullable=False)
    payment_method = db.Column(db.String(20), default="cash", nullable=False)
    check_in = db.Column(db.DateTime, nullable=True)
    check_out = db.Column(db.DateTime, nullable=True)
    room_number = db.Column(db.String(10), nullable=True, index=True)
    num_people = db.Column(db.Integer, default=1, nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    created_by_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False)
    documents = db.relationship("Document", backref="person", cascade="all, delete-orphan", lazy=True)
    members = db.relationship(
        "PersonMember",
        backref="person",
        cascade="all, delete-orphan",
        order_by="PersonMember.slot",
        lazy=True,
    )

    @property
    def general_documents(self):
        return [d for d in self.documents if d.category != "payment_screenshot"]

    @property
    def payment_screenshots(self):
        return [d for d in self.documents if d.category == "payment_screenshot"]

    def member_by_slot(self, slot):
        for m in self.members:
            if m.slot == slot:
                return m
        return None


class PersonMember(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    person_id = db.Column(db.Integer, db.ForeignKey("person.id"), nullable=False)
    slot = db.Column(db.Integer, nullable=False)
    aadhaar_encrypted = db.Column(db.Text, nullable=True)
    aadhaar_last4 = db.Column(db.String(4), nullable=True)
    __table_args__ = (db.UniqueConstraint("person_id", "slot", name="uq_person_member_slot"),)


class Document(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    person_id = db.Column(db.Integer, db.ForeignKey("person.id"), nullable=False)
    original_name = db.Column(db.String(255), nullable=False)
    stored_name = db.Column(db.String(255), unique=True, nullable=False)
    category = db.Column(db.String(32), default="document", nullable=False)
    member_slot = db.Column(db.Integer, nullable=True)
    uploaded_at = db.Column(db.DateTime, default=utcnow, nullable=False)


def ensure_schema():
    """Add new columns safely to existing SQLite or PostgreSQL databases without losing records."""
    db.create_all()
    engine = db.engine
    inspector = inspect(engine)
    dialect = engine.dialect.name

    person_cols = {col["name"] for col in inspector.get_columns("person")}
    doc_cols = {col["name"] for col in inspector.get_columns("document")}
    person_indexes = {idx["name"] for idx in inspector.get_indexes("person")}

    bool_false = "FALSE" if dialect == "postgresql" else "0"
    dt_type = "TIMESTAMP" if dialect == "postgresql" else "DATETIME"

    statements = []
    added_payment_method = False
    if "payment_done" not in person_cols:
        statements.append(f"ALTER TABLE person ADD COLUMN payment_done BOOLEAN NOT NULL DEFAULT {bool_false}")
    if "payment_method" not in person_cols:
        statements.append("ALTER TABLE person ADD COLUMN payment_method VARCHAR(20) NOT NULL DEFAULT 'cash'")
        added_payment_method = True
    if "check_in" not in person_cols:
        statements.append(f"ALTER TABLE person ADD COLUMN check_in {dt_type}")
    if "check_out" not in person_cols:
        statements.append(f"ALTER TABLE person ADD COLUMN check_out {dt_type}")
    if "room_number" not in person_cols:
        statements.append("ALTER TABLE person ADD COLUMN room_number VARCHAR(10)")
    if "num_people" not in person_cols:
        statements.append("ALTER TABLE person ADD COLUMN num_people INTEGER NOT NULL DEFAULT 1")
    if "category" not in doc_cols:
        statements.append("ALTER TABLE document ADD COLUMN category VARCHAR(32) NOT NULL DEFAULT 'document'")
    if "member_slot" not in doc_cols:
        statements.append("ALTER TABLE document ADD COLUMN member_slot INTEGER")

    if statements:
        with engine.begin() as conn:
            for sql in statements:
                conn.execute(text(sql))
            if added_payment_method:
                bool_true = "TRUE" if dialect == "postgresql" else "1"
                conn.execute(text(f"UPDATE person SET payment_method = 'online' WHERE payment_done = {bool_true}"))

    if "ix_person_room_number" not in person_indexes:
        with engine.begin() as conn:
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_person_room_number ON person (room_number)"))

    # Backfill slot-1 PersonMember rows for existing records with Aadhaar saved
    for person in Person.query.filter(Person.aadhaar_encrypted.isnot(None)).all():
        if person.member_by_slot(1) is None:
            db.session.add(
                PersonMember(
                    person_id=person.id,
                    slot=1,
                    aadhaar_encrypted=person.aadhaar_encrypted,
                    aadhaar_last4=person.aadhaar_last4,
                )
            )
    db.session.commit()


def get_fernet():
    key = os.environ.get("FERNET_KEY", "").strip()
    if not key:
        raise RuntimeError("FERNET_KEY is missing. Follow the README setup instructions.")
    return Fernet(key.encode())


def encrypt_aadhaar(value):
    value = (value or "").replace(" ", "").replace("-", "")
    if not value:
        return None, None
    if not (value.isdigit() and len(value) == 12):
        raise ValueError("Aadhaar number must contain exactly 12 digits.")
    return get_fernet().encrypt(value.encode()).decode(), value[-4:]


def decrypt_aadhaar(value):
    if not value:
        return ""
    try:
        return get_fernet().decrypt(value.encode()).decode()
    except (InvalidToken, ValueError):
        return "Unavailable (encryption key mismatch)"


def allowed_extension(filename, allowed=ALLOWED_EXTENSIONS):
    if "." not in filename:
        return None
    ext = filename.rsplit(".", 1)[1].lower()
    return ext if ext in allowed else None


def parse_datetime_local(raw, label):
    value = (raw or "").strip()
    if not value:
        return None
    normalized = " ".join(value.split())
    try:
        return datetime.fromisoformat(normalized)
    except ValueError:
        pass
    for fmt in (
        "%d-%m-%Y %H:%M",
        "%d/%m/%Y %H:%M",
        "%d-%m-%Y %I:%M %p",
        "%d/%m/%Y %I:%M %p",
        "%d-%m-%Y %I:%M%p",
        "%d/%m/%Y %I:%M%p",
        "%Y-%m-%d %I:%M %p",
        "%Y-%m-%d %I:%M%p",
        "%d-%m-%Y",
        "%d/%m/%Y",
    ):
        try:
            return datetime.strptime(normalized, fmt)
        except ValueError:
            continue
    raise ValueError(
        f"Invalid {label} date and time. Use the calendar button or type DD-MM-YYYY HH:MM AM/PM (e.g. 20-12-2026 02:30 PM)."
    )


def format_booking_window(check_in, check_out):
    fmt = "%d %b %Y, %I:%M %p"
    if check_in and check_out:
        return f"{check_in.strftime(fmt)} to {check_out.strftime(fmt)}"
    if check_in:
        return f"from {check_in.strftime(fmt)} (no check-out set yet)"
    if check_out:
        return f"until {check_out.strftime(fmt)} (no check-in set)"
    return "dates not specified (active assignment)"


def intervals_overlap(a_start, a_end, b_start, b_end):
    """Treat None start as -inf and None end as +inf; back-to-back checkout/check-in is allowed."""
    a_before_b_end = a_start is None or b_end is None or a_start < b_end
    b_before_a_end = b_start is None or a_end is None or b_start < a_end
    return a_before_b_end and b_before_a_end


def find_room_conflict(room_number, check_in, check_out, exclude_person_id=None):
    if not room_number:
        return None
    query = Person.query.filter(Person.room_number == room_number)
    if exclude_person_id is not None:
        query = query.filter(Person.id != exclude_person_id)
    for other in query.all():
        if intervals_overlap(check_in, check_out, other.check_in, other.check_out):
            return other
    return None


def parse_payment_method(form):
    selected = form.getlist("payment_method")
    if "online" in selected and "cash" in selected:
        raise ValueError("Please select only one payment option: Cash or Online Payment.")
    return "online" if "online" in selected else "cash"


def parse_num_people(raw):
    value = (raw or "1").strip()
    try:
        count = int(value)
    except ValueError as exc:
        raise ValueError(f"Number of people must be between 1 and {MAX_PEOPLE_PER_RECORD}.") from exc
    if not (1 <= count <= MAX_PEOPLE_PER_RECORD):
        raise ValueError(f"Number of people must be between 1 and {MAX_PEOPLE_PER_RECORD}.")
    return count


def csv_safe(value):
    """Neutralize spreadsheet formula injection for CSV exports."""
    if value is None:
        return ""
    text_val = str(value)
    if text_val and text_val[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text_val
    return text_val


def admin_required(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        if not current_user.is_authenticated or not current_user.is_admin:
            abort(403)
        return view(*args, **kwargs)

    return wrapped


def create_app():
    base_dir = Path(__file__).resolve().parent
    load_env_file(base_dir / ".env")

    instance_dir = base_dir / "instance"
    instance_dir.mkdir(parents=True, exist_ok=True)
    default_db_uri = f"sqlite:///{(instance_dir / 'people_records.db').as_posix()}"

    app = Flask(__name__, instance_path=str(instance_dir))
    secret_key = os.environ.get("SECRET_KEY", "").strip()
    if not secret_key:
        secret_key = secrets.token_urlsafe(48)
    app.config["SECRET_KEY"] = secret_key
    app.config["SQLALCHEMY_DATABASE_URI"] = os.environ.get("DATABASE_URL", default_db_uri)
    app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
    app.config["MAX_CONTENT_LENGTH"] = MAX_FILE_SIZE
    app.config["UPLOAD_FOLDER"] = os.environ.get("UPLOAD_FOLDER") or str(base_dir / "uploads")
    app.config["SESSION_COOKIE_HTTPONLY"] = True
    app.config["SESSION_COOKIE_SAMESITE"] = "Lax"

    db.init_app(app)
    login_manager.init_app(app)
    csrf.init_app(app)
    login_manager.login_view = "login"
    login_manager.login_message = "Please sign in to continue."

    def safe_upload_path(stored_name):
        upload_root = Path(app.config["UPLOAD_FOLDER"]).resolve()
        candidate = (upload_root / Path(stored_name).name).resolve()
        if candidate.parent != upload_root:
            abort(404)
        return candidate

    def has_users():
        return db.session.query(User.id).first() is not None

    def get_room_bookings(exclude_person_id=None):
        query = Person.query.filter(Person.room_number.isnot(None), Person.room_number != "")
        if exclude_person_id is not None:
            query = query.filter(Person.id != exclude_person_id)
        return [
            {
                "room": p.room_number,
                "name": p.name,
                "check_in": p.check_in.strftime("%Y-%m-%dT%H:%M") if p.check_in else None,
                "check_out": p.check_out.strftime("%Y-%m-%dT%H:%M") if p.check_out else None,
                "window": format_booking_window(p.check_in, p.check_out),
            }
            for p in query.all()
        ]

    def build_form_data(person=None, form=None):
        if form is not None:
            payment_choices = form.getlist("payment_method")
            payment_method = "online" if ("online" in payment_choices and "cash" not in payment_choices) else "cash"
            try:
                num_people = max(1, min(MAX_PEOPLE_PER_RECORD, int(form.get("num_people", "1"))))
            except ValueError:
                num_people = 1
            aadhaar_inputs = {}
            for slot in range(1, MAX_PEOPLE_PER_RECORD + 1):
                aadhaar_inputs[str(slot)] = form.get(f"aadhaar_{slot}", "")
            return {
                "name": form.get("name", ""),
                "phone": form.get("phone", ""),
                "address": form.get("address", ""),
                "notes": form.get("notes", ""),
                "payment_method": payment_method,
                "check_in": form.get("check_in", ""),
                "check_out": form.get("check_out", ""),
                "room_number": form.get("room_number", ""),
                "num_people": num_people,
                "aadhaar_inputs": aadhaar_inputs,
            }
        if person is not None:
            return {
                "name": person.name or "",
                "phone": person.phone or "",
                "address": person.address or "",
                "notes": person.notes or "",
                "payment_method": person.payment_method if person.payment_method in ("cash", "online") else ("online" if person.payment_done else "cash"),
                "check_in": person.check_in.strftime("%d-%m-%Y %I:%M %p") if person.check_in else "",
                "check_out": person.check_out.strftime("%d-%m-%Y %I:%M %p") if person.check_out else "",
                "room_number": person.room_number or "",
                "num_people": max(1, person.num_people or 1),
                "aadhaar_inputs": {},
            }
        return {
            "name": "",
            "phone": "",
            "address": "",
            "notes": "",
            "payment_method": "cash",
            "check_in": "",
            "check_out": "",
            "room_number": "",
            "num_people": 1,
            "aadhaar_inputs": {},
        }

    def render_person_form(person=None, form=None):
        existing_aadhaar_last4 = {}
        existing_doc_counts = {}
        if person is not None:
            for m in person.members:
                if m.aadhaar_last4:
                    existing_aadhaar_last4[str(m.slot)] = m.aadhaar_last4
            if "1" not in existing_aadhaar_last4 and person.aadhaar_last4:
                existing_aadhaar_last4["1"] = person.aadhaar_last4
            for d in person.general_documents:
                key = str(d.member_slot or 1)
                existing_doc_counts[key] = existing_doc_counts.get(key, 0) + 1
        return render_template(
            "person_form.html",
            person=person,
            form_data=build_form_data(person=person, form=form),
            rooms_by_floor=ROOMS_BY_FLOOR,
            room_bookings=get_room_bookings(exclude_person_id=person.id if person else None),
            max_people=MAX_PEOPLE_PER_RECORD,
            existing_aadhaar_last4=existing_aadhaar_last4,
            existing_doc_counts=existing_doc_counts,
        )

    @login_manager.user_loader
    def load_user(user_id):
        try:
            return db.session.get(User, int(user_id))
        except (TypeError, ValueError):
            return None

    @app.errorhandler(413)
    def too_large(_):
        flash("File is too large. Maximum size is 20 MB.", "error")
        return redirect(request.referrer or url_for("index"))

    @app.errorhandler(403)
    def forbidden(_):
        flash("You do not have permission to access that page.", "error")
        return redirect(url_for("index"))

    @app.before_request
    def redirect_to_setup_if_needed():
        if request.endpoint not in ("setup", "static") and not has_users():
            return redirect(url_for("setup"))

    @app.route("/setup", methods=["GET", "POST"])
    def setup():
        if has_users():
            return redirect(url_for("login"))
        if request.method == "POST":
            username = request.form.get("username", "").strip()
            password = request.form.get("password", "")
            confirm = request.form.get("confirm_password", "")
            if not username:
                flash("Username is required.", "error")
            elif len(username) > 80:
                flash("Username must be 80 characters or fewer.", "error")
            elif len(password) < MIN_PASSWORD_LENGTH:
                flash(f"Password must be at least {MIN_PASSWORD_LENGTH} characters.", "error")
            elif password != confirm:
                flash("Passwords do not match.", "error")
            else:
                user = User(username=username, is_admin=True, active=True)
                user.set_password(password)
                db.session.add(user)
                db.session.commit()
                login_user(user)
                flash("Administrator account created. Welcome!", "success")
                return redirect(url_for("index"))
        return render_template("setup.html", min_password_length=MIN_PASSWORD_LENGTH)

    @app.route("/login", methods=["GET", "POST"])
    def login():
        if not has_users():
            return redirect(url_for("setup"))
        if current_user.is_authenticated:
            return redirect(url_for("index"))
        if request.method == "POST":
            user = User.query.filter_by(username=request.form.get("username", "").strip()).first()
            if user and user.active and user.check_password(request.form.get("password", "")):
                login_user(user)
                next_url = request.args.get("next", "")
                if next_url and next_url.startswith("/") and not next_url.startswith("//"):
                    return redirect(next_url)
                return redirect(url_for("index"))
            flash("Incorrect username or password.", "error")
        return render_template("login.html")

    @app.post("/logout")
    @login_required
    def logout():
        logout_user()
        return redirect(url_for("login"))

    @app.route("/")
    @login_required
    def index():
        total = Person.query.count()
        docs = Document.query.count()
        q = request.args.get("q", "").strip()
        query = Person.query
        if q:
            member_match_ids = db.session.query(PersonMember.person_id).filter(
                PersonMember.aadhaar_last4.ilike(f"%{q}%")
            )
            query = query.filter(
                or_(
                    Person.name.ilike(f"%{q}%"),
                    Person.phone.ilike(f"%{q}%"),
                    Person.aadhaar_last4.ilike(f"%{q}%"),
                    Person.room_number.ilike(f"%{q}%"),
                    Person.id.in_(member_match_ids),
                )
            )
        people = query.order_by(Person.created_at.desc()).limit(500).all()
        return render_template("index.html", people=people, total=total, docs=docs, q=q)

    def save_file_list(person, field_name, allowed, category, error_message, default_stem="document", member_slot=None):
        upload_dir = Path(app.config["UPLOAD_FOLDER"])
        upload_dir.mkdir(parents=True, exist_ok=True)
        saved_paths = []
        for file in request.files.getlist(field_name):
            if not file or not file.filename:
                continue
            ext = allowed_extension(file.filename, allowed=allowed)
            if not ext:
                raise ValueError(error_message)
            original = secure_filename(file.filename)
            if not original or not allowed_extension(original, allowed=allowed):
                original = f"{default_stem}.{ext}"
            stored = f"{uuid.uuid4().hex}_{original}"
            target = upload_dir / stored
            file.save(str(target))
            saved_paths.append(target)
            db.session.add(
                Document(
                    person_id=person.id,
                    original_name=original,
                    stored_name=stored,
                    category=category,
                    member_slot=member_slot,
                )
            )
        return saved_paths

    def cleanup_files(paths):
        for path in paths:
            try:
                if path.is_file():
                    path.unlink()
            except OSError:
                pass

    def validate_and_parse_person_fields(form, exclude_person_id=None):
        name = form.get("name", "").strip()
        phone = form.get("phone", "").strip()
        if not name or not phone:
            raise ValueError("Name and phone number are required.")

        num_people = parse_num_people(form.get("num_people", "1"))

        check_in = parse_datetime_local(form.get("check_in", ""), "check-in")
        check_out = parse_datetime_local(form.get("check_out", ""), "check-out")
        if check_in and check_out and check_out <= check_in:
            raise ValueError("Check-out date and time must be after check-in.")

        room_number = form.get("room_number", "").strip() or None
        if room_number and room_number not in VALID_ROOMS:
            raise ValueError("Please select a valid room number (101–110 or 201–210).")

        if room_number:
            conflict = find_room_conflict(room_number, check_in, check_out, exclude_person_id=exclude_person_id)
            if conflict:
                window = format_booking_window(conflict.check_in, conflict.check_out)
                raise ValueError(
                    f"Room {room_number} is already assigned to {conflict.name} ({window}). "
                    "Please choose a different room or adjust the check-in/check-out dates."
                )

        payment_method = parse_payment_method(form)
        has_payment_files = any(f and f.filename for f in request.files.getlist("payment_screenshot"))
        if has_payment_files and payment_method != "online":
            raise ValueError("Select 'Online Payment' before uploading payment proof.")

        return {
            "name": name,
            "phone": phone,
            "address": form.get("address", "").strip(),
            "notes": form.get("notes", "").strip(),
            "check_in": check_in,
            "check_out": check_out,
            "room_number": room_number,
            "num_people": num_people,
            "payment_method": payment_method,
            "payment_done": payment_method == "online",
        }

    def save_member_aadhaars_and_docs(person, num_people, form):
        saved_paths = []
        for slot in range(1, num_people + 1):
            raw_aadhaar = form.get(f"aadhaar_{slot}", "").strip()
            if not raw_aadhaar and slot == 1:
                # Backward compatibility for legacy single-field name "aadhaar"
                raw_aadhaar = form.get("aadhaar", "").strip()
            if raw_aadhaar:
                try:
                    encrypted, last4 = encrypt_aadhaar(raw_aadhaar)
                except ValueError as exc:
                    raise ValueError(f"Person {slot}: {exc}") from exc
                member = person.member_by_slot(slot)
                if member is None:
                    db.session.add(
                        PersonMember(
                            person_id=person.id,
                            slot=slot,
                            aadhaar_encrypted=encrypted,
                            aadhaar_last4=last4,
                        )
                    )
                else:
                    member.aadhaar_encrypted = encrypted
                    member.aadhaar_last4 = last4
                if slot == 1:
                    person.aadhaar_encrypted = encrypted
                    person.aadhaar_last4 = last4

            saved_paths.extend(
                save_file_list(
                    person,
                    f"documents_{slot}",
                    ALLOWED_EXTENSIONS,
                    "document",
                    f"Person {slot}: Only PDF, PNG, JPG and JPEG files are allowed for supporting documents.",
                    member_slot=slot,
                )
            )
        # Backward compatibility for legacy single-field name "documents"
        saved_paths.extend(
            save_file_list(
                person,
                "documents",
                ALLOWED_EXTENSIONS,
                "document",
                "Only PDF, PNG, JPG and JPEG files are allowed for supporting documents.",
                member_slot=1,
            )
        )
        return saved_paths

    @app.route("/people/new", methods=["GET", "POST"])
    @login_required
    def new_person():
        if request.method == "POST":
            saved_paths = []
            try:
                fields = validate_and_parse_person_fields(request.form)
                person = Person(
                    name=fields["name"],
                    phone=fields["phone"],
                    address=fields["address"],
                    notes=fields["notes"],
                    payment_done=fields["payment_done"],
                    payment_method=fields["payment_method"],
                    check_in=fields["check_in"],
                    check_out=fields["check_out"],
                    room_number=fields["room_number"],
                    num_people=fields["num_people"],
                    created_by_id=current_user.id,
                )
                db.session.add(person)
                db.session.flush()
                saved_paths.extend(save_member_aadhaars_and_docs(person, fields["num_people"], request.form))
                if fields["payment_method"] == "online":
                    saved_paths.extend(
                        save_file_list(
                            person,
                            "payment_screenshot",
                            PAYMENT_PROOF_EXTENSIONS,
                            "payment_screenshot",
                            "Payment proof files must be PDF, JPG, JPEG or PNG.",
                            default_stem="payment_proof",
                        )
                    )
                db.session.commit()
                flash("Record saved successfully.", "success")
                return redirect(url_for("person_detail", person_id=person.id))
            except ValueError as exc:
                db.session.rollback()
                cleanup_files(saved_paths)
                flash(str(exc), "error")
                return render_person_form(person=None, form=request.form)
            except Exception:
                db.session.rollback()
                cleanup_files(saved_paths)
                app.logger.exception("Could not save record")
                flash("Could not save the record. Check the file type and try again.", "error")
                return render_person_form(person=None, form=request.form)
        return render_person_form(person=None)

    @app.route("/people/<int:person_id>")
    @login_required
    def person_detail(person_id):
        person = db.get_or_404(Person, person_id)
        member_entries = []
        slots_seen = set()
        for m in person.members:
            if m.aadhaar_encrypted:
                slots_seen.add(m.slot)
                member_entries.append(
                    {
                        "slot": m.slot,
                        "last4": m.aadhaar_last4,
                        "full": decrypt_aadhaar(m.aadhaar_encrypted),
                    }
                )
        if 1 not in slots_seen and person.aadhaar_encrypted:
            member_entries.insert(
                0,
                {
                    "slot": 1,
                    "last4": person.aadhaar_last4,
                    "full": decrypt_aadhaar(person.aadhaar_encrypted),
                },
            )
        return render_template(
            "detail.html",
            person=person,
            aadhaar=decrypt_aadhaar(person.aadhaar_encrypted),
            member_entries=member_entries,
        )

    @app.route("/people/<int:person_id>/edit", methods=["GET", "POST"])
    @login_required
    def edit_person(person_id):
        person = db.get_or_404(Person, person_id)
        if request.method == "POST":
            saved_paths = []
            try:
                fields = validate_and_parse_person_fields(request.form, exclude_person_id=person.id)
                had_screenshots = bool(person.payment_screenshots)
                person.name = fields["name"]
                person.phone = fields["phone"]
                person.address = fields["address"]
                person.notes = fields["notes"]
                person.payment_done = fields["payment_done"]
                person.payment_method = fields["payment_method"]
                person.check_in = fields["check_in"]
                person.check_out = fields["check_out"]
                person.room_number = fields["room_number"]
                person.num_people = fields["num_people"]

                saved_paths.extend(save_member_aadhaars_and_docs(person, fields["num_people"], request.form))
                if fields["payment_method"] == "online":
                    saved_paths.extend(
                        save_file_list(
                            person,
                            "payment_screenshot",
                            PAYMENT_PROOF_EXTENSIONS,
                            "payment_screenshot",
                            "Payment proof files must be PDF, JPG, JPEG or PNG.",
                            default_stem="payment_proof",
                        )
                    )
                db.session.commit()
                if fields["payment_method"] != "online" and had_screenshots:
                    flash("Record updated. Previously uploaded payment proof was kept safely.", "success")
                else:
                    flash("Record updated.", "success")
                return redirect(url_for("person_detail", person_id=person.id))
            except ValueError as exc:
                db.session.rollback()
                cleanup_files(saved_paths)
                flash(str(exc), "error")
                return render_person_form(person=person, form=request.form)
            except Exception:
                db.session.rollback()
                cleanup_files(saved_paths)
                app.logger.exception("Could not update record")
                flash("Could not update the record. Check the file type and try again.", "error")
                return render_person_form(person=person, form=request.form)
        return render_person_form(person=person)

    @app.get("/documents/<int:document_id>")
    @login_required
    def download_document(document_id):
        document = db.get_or_404(Document, document_id)
        path = safe_upload_path(document.stored_name)
        if not path.is_file():
            abort(404)
        inline = request.args.get("inline") == "1"
        return send_file(path, as_attachment=not inline, download_name=document.original_name)

    @app.post("/documents/<int:document_id>/delete")
    @login_required
    def delete_document(document_id):
        document = db.get_or_404(Document, document_id)
        person_id = document.person_id
        path = safe_upload_path(document.stored_name)
        label = "Payment screenshot" if document.category == "payment_screenshot" else "Document"
        db.session.delete(document)
        db.session.commit()
        cleanup_files([path])
        flash(f"{label} deleted.", "success")
        return redirect(url_for("person_detail", person_id=person_id))

    @app.post("/people/<int:person_id>/delete")
    @login_required
    def delete_person(person_id):
        person = db.get_or_404(Person, person_id)
        paths = [safe_upload_path(doc.stored_name) for doc in person.documents]
        db.session.delete(person)
        db.session.commit()
        cleanup_files(paths)
        flash("Record deleted.", "success")
        return redirect(url_for("index"))

    @app.route("/users", methods=["GET", "POST"])
    @login_required
    @admin_required
    def manage_users():
        if request.method == "POST":
            username = request.form.get("username", "").strip()
            password = request.form.get("password", "")
            is_admin = request.form.get("is_admin") == "1"
            if not username:
                flash("Username is required.", "error")
            elif len(username) > 80:
                flash("Username must be 80 characters or fewer.", "error")
            elif User.query.filter_by(username=username).first():
                flash("That username already exists.", "error")
            elif len(password) < MIN_PASSWORD_LENGTH:
                flash(f"Password must be at least {MIN_PASSWORD_LENGTH} characters.", "error")
            else:
                user = User(username=username, is_admin=is_admin, active=True)
                user.set_password(password)
                db.session.add(user)
                db.session.commit()
                flash(f"User '{username}' created.", "success")
                return redirect(url_for("manage_users"))
        users = User.query.order_by(User.id).all()
        return render_template("users.html", users=users, min_password_length=MIN_PASSWORD_LENGTH)

    @app.post("/users/<int:user_id>/toggle")
    @login_required
    @admin_required
    def toggle_user(user_id):
        user = db.get_or_404(User, user_id)
        if user.id == current_user.id:
            flash("You cannot deactivate your own account.", "error")
            return redirect(url_for("manage_users"))
        user.active = not user.active
        db.session.commit()
        status = "activated" if user.active else "deactivated"
        flash(f"User '{user.username}' {status}.", "success")
        return redirect(url_for("manage_users"))

    @app.post("/users/<int:user_id>/delete")
    @login_required
    @admin_required
    def delete_user(user_id):
        user = db.get_or_404(User, user_id)
        is_self = user.id == current_user.id
        username = user.username
        fallback_user = (
            User.query.filter(User.id != user.id)
            .order_by(User.is_admin.desc(), User.active.desc(), User.id.asc())
            .first()
        )
        if fallback_user is not None:
            Person.query.filter_by(created_by_id=user.id).update({"created_by_id": fallback_user.id})
        elif db.engine.dialect.name == "postgresql" and Person.query.filter_by(created_by_id=user.id).first():
            flash("Cannot delete the last account while records still reference it on PostgreSQL.", "error")
            return redirect(url_for("manage_users"))
        if is_self:
            logout_user()
        db.session.delete(user)
        db.session.commit()
        if is_self:
            flash(f"Your account '{username}' has been deleted.", "success")
            return redirect(url_for("setup") if not has_users() else url_for("login"))
        flash(f"User '{username}' has been deleted.", "success")
        return redirect(url_for("manage_users"))

    @app.get("/export.csv")
    @login_required
    def export_csv():
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(
            [
                "Record ID",
                "Name",
                "Phone",
                "Aadhaar (last 4 digits only)",
                "Date of birth",
                "Address",
                "Created",
                "Room Number",
                "Number of People",
                "Check-in",
                "Check-out",
                "Payment Status",
            ]
        )
        for p in Person.query.order_by(Person.id).all():
            last4_list = [m.aadhaar_last4 for m in p.members if m.aadhaar_last4]
            if not last4_list and p.aadhaar_last4:
                last4_list = [p.aadhaar_last4]
            writer.writerow(
                [
                    p.id,
                    csv_safe(p.name),
                    csv_safe(p.phone),
                    csv_safe(", ".join(last4_list)),
                    csv_safe(p.date_of_birth or ""),
                    csv_safe(p.address or ""),
                    csv_safe(p.created_at.strftime("%Y-%m-%d %H:%M:%S")),
                    csv_safe(p.room_number or ""),
                    csv_safe(p.num_people or 1),
                    csv_safe(p.check_in.strftime("%Y-%m-%d %H:%M") if p.check_in else ""),
                    csv_safe(p.check_out.strftime("%Y-%m-%d %H:%M") if p.check_out else ""),
                    "Online Payment" if p.payment_method == "online" else "Cash",
                ]
            )
        mem = io.BytesIO(output.getvalue().encode("utf-8-sig"))
        mem.seek(0)
        return send_file(mem, mimetype="text/csv", as_attachment=True, download_name="people_records.csv")

    @app.cli.command("init-db")
    def init_db():
        ensure_schema()
        print("Database tables are ready.")

    @app.cli.command("create-user")
    def create_user():
        import getpass

        username = input("Username: ").strip()
        if not username or User.query.filter_by(username=username).first():
            print("Username is blank or already exists.")
            return
        password = getpass.getpass(f"Password (minimum {MIN_PASSWORD_LENGTH} characters): ")
        if len(password) < MIN_PASSWORD_LENGTH:
            print(f"Password must be at least {MIN_PASSWORD_LENGTH} characters.")
            return
        admin = input("Make this user an administrator? (y/N): ").strip().lower() == "y"
        user = User(username=username, is_admin=admin, active=True)
        user.set_password(password)
        db.session.add(user)
        db.session.commit()
        print(f"User '{username}' created.")

    with app.app_context():
        ensure_schema()

    return app


app = create_app()


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    print(f"Starting People Record Management System on http://{host}:{port}")
    try:
        from waitress import serve

        serve(app, host=host, port=port)
    except ImportError:
        app.run(host=host, port=port, debug=False)
