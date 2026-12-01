const nodeCrypto = require("crypto");
const logger = require("../utils/logger");
const crypto = require("../services/aadhaar_crypto");
const config = require("../config/aadhaar");
const kycConfig = require("../config/sandbox_kyc");
const { SandboxError, FAILURE } = require("../services/sandbox_client");
const secureQr = require("../utils/aadhaar_secure_qr");
const { qrAuthoritativeFields } = require("../utils/aadhaar_qr_authoritative");

/**
 * Stage 0C / C2 — Aadhaar verification, and what it is for.
 *
 * The flow HR follows:
 *
 *   verify  ->  we already know this person?  ->  yes: Rejoin employee 412
 *                                            \->  no:  confirm the verified
 *                                                      details, then Create
 *
 * DUPLICATE DETECTION IS THE POINT. A person is one `employee_id` for life.
 * The weakest moment for that rule is a returning employee whose name is
 * spelled differently, so HR creates a second record and the employment
 * history splits in two. A verified Aadhaar closes that: the fingerprint is
 * unique, so the same person cannot become two employees, and the answer HR
 * gets is not a constraint error but "this is employee 412, who left on
 * 2024-05-31 - use Rejoin".
 *
 * WHAT VERIFICATION MEANS HERE. `provider: manual` records that an authorised
 * HR user checked the number against the issuing authority themselves and is
 * attesting to it, with consent captured. Every field a real provider
 * integration needs - provider name, reference, verified timestamp, failure
 * reason - is captured now, so wiring one later is a new service module and a
 * config value, and Create Employee does not change again.
 */

/**
 * The ONLY employee fields a verified demographic payload may fill.
 *
 * An allowlist, not a merge: a provider payload must never be able to set a
 * designation, a store, a salary or a status. Those are decisions, not facts
 * about a person.
 */
const DEMOGRAPHIC_MAP = {
  // The provider's field names, verbatim, so the mapping needs no translation
  // layer in between to get out of step. `date_of_birth` is what the
  // DigiLocker Aadhaar read carries; `dob` is accepted too because the manual
  // path uses the column name.
  name: "employee_name",
  date_of_birth: "dob",
  dob: "dob",
  gender: "gender",
  address: "permanent_address",
};

/** Gender comes back spelled several ways; the column holds one letter. */
const GENDER = { M: "M", MALE: "M", F: "F", FEMALE: "F", O: "O", OTHER: "O", T: "O", TRANSGENDER: "O" };

class ValidationError extends Error {
  constructor(message, httpCode = 422) {
    super(message);
    this.name = "ValidationError";
    this.httpCode = httpCode;
  }
}
class ConflictError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "ConflictError";
    this.httpCode = 409;
    this.detail = detail;
  }
}

const isoDate = (value) => {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const t = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  // dd-mm-yyyy and dd/mm/yyyy are what Indian KYC payloads usually carry.
  const m = t.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

class EmployeeAadhaarUsecase {
  /**
   * `sandboxAadhaar` is the provider boundary. When it is absent or disabled
   * the DigiLocker flow refuses rather than falling back to anything: a Sandbox
   * outage must never quietly become a manual attestation.
   */
  constructor(aadhaarRepo, sandboxAadhaar, qr = null) {
    this.repo = aadhaarRepo;
    this.provider = sandboxAadhaar || null;
    // The Secure QR path's two dependencies: UIDAI's public keys, and the
    // JPEG 2000 -> PNG conversion for showing the photo. Injected by tests;
    // the real ones are loaded only when a QR is actually verified.
    this.qr = qr;
  }

  _qr() {
    if (!this.qr) {
      this.qr = {
        getKeys: require("../services/uidai_qr_keys").getKeys,
        toPng: require("../utils/jp2_to_png").jp2ToPngDataUri,
      };
    }
    return this.qr;
  }

  /**
   * VERIFY BY THE AADHAAR SECURE QR - the alternative to DigiLocker.
   *
   * HR scans the large QR on the employee's Aadhaar and types the full number.
   * The QR's UIDAI signature is checked against UIDAI's published public keys
   * ON THIS SERVER - no provider call, no OTP, nothing for the employee to
   * open - and the QR's last four digits must match the number typed.
   *
   * IT ENDS EXACTLY WHERE DIGILOCKER ENDS: a `verified` verification row with
   * the same fingerprint, ciphertext and demographics, answered with the same
   * create / rejoin / already-employed decision. Create Employee and the
   * existing-employee attach consume it unchanged, duplicate check included.
   *
   * WHAT IT DOES NOT PROVE: that the person holding the card is its owner.
   * The QR's photo is returned (as a PNG, for display only - it is not
   * stored) so HR can compare it with the person, and the screen requires
   * them to confirm that before continuing.
   */
  async verifyQr(input, { actorEmployeeId = null, ip = null, targetEmployeeId = null } = {}) {
    this.assertEnabled();
    if (input.consent_given !== true) {
      throw new ValidationError(
        "consent_given must be true: an Aadhaar may not be verified without the holder's consent"
      );
    }
    // Throws a ValidationError naming the problem and never the number.
    const digits = crypto.normalise(input.aadhaar_number);
    const derived = crypto.derive(digits);

    let parsed;
    try {
      parsed = secureQr.parse(input.qr_data);
    } catch (err) {
      if (err instanceof secureQr.SecureQrError) throw new ValidationError(err.message);
      throw err;
    }

    const qr = this._qr();
    const keys = await qr.getKeys();
    if (!keys || !keys.length) {
      throw new ValidationError(
        "UIDAI's public keys are not available on this server, so the QR cannot be checked right now. Upload the Aadhaar copy instead, and verify later.",
        503
      );
    }
    const signer = secureQr.verifySignature(parsed, keys.map((k) => k.key));
    if (signer < 0) {
      this._log(logger.LEVEL.ERROR, "QR-SIGNATURE-FAILED", "an Aadhaar QR failed the UIDAI signature check", {
        actorEmployeeId,
        last4: parsed.aadhaar_last4,
      });
      throw new ValidationError(
        "This QR is not signed by UIDAI. It may be altered or not a genuine Aadhaar."
      );
    }
    if (parsed.aadhaar_last4 !== derived.last4) {
      throw new ValidationError(
        `The Aadhaar in this QR ends ${parsed.aadhaar_last4}, but the number entered ends ${derived.last4}. Check the number and scan again.`
      );
    }

    const demographics = EmployeeAadhaarUsecase.stripAadhaarKeys(secureQr.demographicsOf(parsed));
    const now = new Date();
    const verificationId = await this.repo.createVerification({
      aadhaar_fingerprint: derived.fingerprint,
      aadhaar_last4: derived.last4,
      aadhaar_ciphertext: derived.ciphertext,
      aadhaar_iv: derived.iv,
      aadhaar_auth_tag: derived.auth_tag,
      key_version: derived.key_version,
      status: "verified",
      provider: "uidai_secure_qr",
      provider_reference: `${keys[signer].name} ${parsed.version}`.slice(0, 128),
      provider_reference_id: String(parsed.reference_timestamp || "").slice(0, 128) || null,
      consent_given: 1,
      consent_version: config.consentVersion,
      consent_actor_employee_id: actorEmployeeId,
      consent_ip: ip,
      consent_at: now,
      initiated_by_employee_id: actorEmployeeId,
      // Bound exactly as a DigiLocker session is: NULL for onboarding, the
      // route's own employee for an existing one. Never from the body.
      target_employee_id: targetEmployeeId === null ? null : Number(targetEmployeeId),
      initiated_at: now,
      verified_at: now,
      demographics_json: JSON.stringify(demographics),
      expires_at: new Date(Date.now() + config.verificationTtlMinutes * 60 * 1000),
    });

    const existing = await this.repo.findByFingerprint(derived.fingerprint);
    if (existing) {
      await this.repo.updateVerification(verificationId, "verified", {
        aadhaar_ciphertext: null,
        aadhaar_iv: null,
        aadhaar_auth_tag: null,
      });
    }
    this._log(
      logger.LEVEL.INFO,
      "QR-VERIFIED",
      `verification ${verificationId} verified by Secure QR for Aadhaar ending ${derived.last4}` +
        (existing ? `; already held by employee ${existing.employee_id}` : ""),
      { verificationId, last4: derived.last4, actorEmployeeId }
    );

    return {
      ...EmployeeAadhaarUsecase.decision({ verificationId, last4: derived.last4, demographics, existing }),
      method: "secure_qr",
      qr_photo: await qr.toPng(parsed.photo),
    };
  }

  /** An opaque handle. The numeric id is a sequence, and therefore guessable. */
  static newSessionToken() {
    return nodeCrypto.randomBytes(32).toString("hex");
  }

  _assertProvider() {
    if (!this.provider || !this.provider.isEnabled()) {
      throw new SandboxError(
        FAILURE.NOT_CONFIGURED,
        "Aadhaar verification is not available: the Sandbox KYC provider is not configured on this server",
        503
      );
    }
  }

  /**
   * Step 1. Opens a DigiLocker session for the employee to consent on, and a
   * local session to track it.
   *
   * HR still enters the Aadhaar number. DigiLocker returns only a MASKED
   * number (last four digits), and the full number is what the duplicate-
   * person fingerprint and PF / ESI filing need - so the number is entered
   * here and DigiLocker's last four must match it before anything is marked
   * verified.
   *
   * The number is validated and checksummed BEFORE the provider is called, so
   * a typo costs nothing, and is reduced to fingerprint + ciphertext + last
   * four immediately afterwards. Nothing downstream holds it.
   */
  async initiate(input, { actorEmployeeId = null, ip = null, targetEmployeeId = null, redirectUrl = null } = {}) {
    this.assertEnabled();
    this._assertProvider();

    if (input.consent_given !== true) {
      throw new ValidationError(
        "consent_given must be true: an Aadhaar may not be sent for verification without the holder's consent"
      );
    }

    // Throws a ValidationError naming the problem and never the number.
    const digits = crypto.normalise(input.aadhaar_number);
    const derived = crypto.derive(digits);

    // The provider call happens before anything is written, so a refusal
    // leaves no half-open session behind.
    const started = await this.provider.startSession({ redirectUrl });

    const expiresAt = new Date(Date.now() + config.verificationTtlMinutes * 60 * 1000);
    const sessionToken = EmployeeAadhaarUsecase.newSessionToken();
    const verificationId = await this.repo.createVerification({
      aadhaar_fingerprint: derived.fingerprint,
      aadhaar_last4: derived.last4,
      aadhaar_ciphertext: derived.ciphertext,
      aadhaar_iv: derived.iv,
      aadhaar_auth_tag: derived.auth_tag,
      key_version: derived.key_version,
      status: "initiated",
      provider: "sandbox",
      provider_reference_id: started.reference_id,
      provider_transaction_id: started.transaction_id,
      consent_given: 1,
      consent_version: config.consentVersion,
      consent_actor_employee_id: actorEmployeeId,
      consent_ip: ip,
      consent_at: new Date(),
      initiated_by_employee_id: actorEmployeeId,
      // THE EMPLOYEE THIS SESSION IS RAISED FOR, and the only thing that may
      // ever consume it. NULL for onboarding, where there is no employee yet.
      // Server-derived from the route's `:employee_id` - never from the body,
      // which is why this is an option and not an input field.
      target_employee_id: targetEmployeeId === null ? null : Number(targetEmployeeId),
      initiated_at: new Date(),
      session_token: sessionToken,
      expires_at: expiresAt,
    });

    this._log(
      logger.LEVEL.INFO,
      "DIGILOCKER-STARTED",
      `verification ${verificationId} initiated for Aadhaar ending ${derived.last4}`,
      { verificationId, last4: derived.last4, actorEmployeeId }
    );

    return {
      code: 200,
      verification_token: sessionToken,
      aadhaar_last4: derived.last4,
      masked_aadhaar: crypto.mask(digits),
      status: "initiated",
      // The DigiLocker page the EMPLOYEE opens. Not stored: it is only a
      // link, and the session id it carries is already on our row.
      authorization_url: started.authorization_url,
      expires_at: expiresAt.toISOString(),
      message:
        "Open the DigiLocker link, log in with the OTP sent to the Aadhaar-linked mobile, and allow Aadhaar to be shared.",
    };
  }

  /**
   * Step 2. Asks DigiLocker whether the employee has finished, and once they
   * have, reads their Aadhaar and only then answers the duplicate question.
   *
   * Safe to call repeatedly: while the employee is still on DigiLocker this
   * answers `status: "pending"` and changes nothing but the check counter.
   */
  async complete(input, { actorEmployeeId = null, targetEmployeeId = null } = {}) {
    this.assertEnabled();
    this._assertProvider();

    const token = String(input.verification_token || "").trim();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new ValidationError("verification_token is required");

    const session = await this.repo.findVerificationByToken(token);
    if (!session) throw new ValidationError("that verification session does not exist", 404);

    // THE TARGET BINDING, AND IT IS CHECKED FIRST.
    //
    // Before the status, before the expiry, before the check counter and a
    // long way before the provider: a token presented against the wrong
    // employee must cost nothing and disclose nothing. In particular it must
    // NOT spend a check, or one employee's verification could be exhausted
    // by aiming it at another.
    EmployeeAadhaarUsecase.assertTargetMatches(session.target_employee_id, targetEmployeeId);

    if (session.status !== "initiated") {
      throw new ConflictError(`that verification session has already been ${session.status}`);
    }
    if (new Date(session.expires_at).getTime() < Date.now()) {
      await this.repo.updateVerification(session.verification_id, "initiated", {
        status: "expired",
        failure_category: "session_expired",
      });
      throw new ValidationError("that verification session has expired; start again");
    }
    // The session belongs to whoever started it. Another HR user cannot
    // finish somebody else's Aadhaar check.
    if (
      session.initiated_by_employee_id !== null &&
      actorEmployeeId !== null &&
      Number(session.initiated_by_employee_id) !== Number(actorEmployeeId)
    ) {
      throw new ConflictError("that verification session was started by another user");
    }
    // `otp_attempts` is the column's historical name; it counts status checks.
    if (Number(session.otp_attempts) >= kycConfig.aadhaar.maxStatusChecks) {
      await this.repo.updateVerification(session.verification_id, "initiated", {
        status: "failed",
        failure_category: "too_many_status_checks",
      });
      throw new ValidationError("too many checks on this verification; start the verification again");
    }

    await this.repo.incrementOtpAttempts(session.verification_id);

    const fail = async (category) => {
      await this.repo.updateVerification(session.verification_id, "initiated", {
        status: "failed",
        failure_category: category,
      });
      this._log(
        logger.LEVEL.ERROR,
        "DIGILOCKER-FAILED",
        `verification ${session.verification_id} failed: ${category}`,
        { verificationId: session.verification_id, category, actorEmployeeId }
      );
    };

    let verified;
    try {
      verified = await this.provider.fetchAadhaar(session.provider_reference_id);
    } catch (err) {
      const category = err instanceof SandboxError ? err.category : "provider_error";
      // A provider hiccup leaves the DigiLocker session usable, so HR can
      // simply check again; anything else closes this session.
      const retryable = [FAILURE.TIMEOUT, FAILURE.UNAVAILABLE, FAILURE.RATE_LIMITED].includes(category);
      if (retryable) {
        this._log(
          logger.LEVEL.ERROR,
          "DIGILOCKER-CHECK-FAILED",
          `verification ${session.verification_id} check failed: ${category}`,
          { verificationId: session.verification_id, category, actorEmployeeId }
        );
      } else {
        await fail(category);
      }
      throw err;
    }

    if (verified.state === "pending") {
      return {
        code: 200,
        status: "pending",
        aadhaar_last4: session.aadhaar_last4,
        message: "DigiLocker consent is not complete yet. Finish on DigiLocker, then check again.",
      };
    }
    if (verified.state !== "verified") {
      await fail(verified.state === "expired" ? "digilocker_session_expired" : "digilocker_consent_failed");
      throw new ValidationError(
        "DigiLocker consent was not completed (declined, failed or expired). Start the verification again."
      );
    }

    // THE DIGILOCKER AADHAAR MUST BE THE ONE HR ENTERED. DigiLocker returns a
    // masked number, so the last four digits are what can be compared; a
    // different Aadhaar (somebody else's DigiLocker account) never verifies
    // the number on this session.
    if (String(verified.aadhaar_last4) !== String(session.aadhaar_last4)) {
      await fail("aadhaar_mismatch");
      throw new ValidationError(
        `The Aadhaar in this DigiLocker account (ending ${verified.aadhaar_last4}) does not match the ` +
          `number entered (ending ${session.aadhaar_last4}). Check the number and start again.`
      );
    }

    const demographics = EmployeeAadhaarUsecase.stripAadhaarKeys(verified.demographics);
    const updated = await this.repo.updateVerification(session.verification_id, "initiated", {
      status: "verified",
      verified_at: new Date(),
      provider_transaction_id: verified.transaction_id,
      demographics_json: JSON.stringify(demographics),
    });
    if (updated === 0) throw new ConflictError("that verification session changed while it was being verified");

    const existing = await this.repo.findByFingerprint(session.aadhaar_fingerprint);
    if (existing) {
      // There is nobody to create, so there is no reason to keep holding an
      // encrypted Aadhaar on this session until it expires.
      await this.repo.updateVerification(session.verification_id, "verified", {
        aadhaar_ciphertext: null,
        aadhaar_iv: null,
        aadhaar_auth_tag: null,
      });
    }
    this._log(
      logger.LEVEL.INFO,
      "VERIFIED",
      `verification ${session.verification_id} verified for Aadhaar ending ${session.aadhaar_last4}` +
        (existing ? `; already held by employee ${existing.employee_id}` : ""),
      { verificationId: session.verification_id, last4: session.aadhaar_last4, actorEmployeeId }
    );

    return EmployeeAadhaarUsecase.decision({
      verificationId: session.verification_id,
      last4: session.aadhaar_last4,
      demographics,
      existing,
    });
  }

  /**
   * DOES THIS SESSION BELONG TO THIS EMPLOYEE?
   *
   * ONE rule, stated once, and both halves of it matter:
   *
   *   session NULL, caller NULL   an ONBOARDING session used by the onboarding
   *                               path. There is no employee yet; Create
   *                               Employee consumes it. Unchanged, and this is
   *                               also every historical row.
   *   session id,   caller same   an EXISTING-EMPLOYEE session used for the
   *                               employee it was raised for. Allowed.
   *   session id,   caller other  the attack: A's session aimed at B. Refused.
   *   session id,   caller NULL   a bound session presented to the onboarding
   *                               path, which would launder the binding away.
   *                               Refused.
   *   session NULL, caller id     an unbound session presented to the
   *                               existing-employee path, which is how a bound
   *                               flow would be entered without ever binding.
   *                               Refused.
   *
   * The last two are not required to close the reported hole and are refused
   * anyway: "belongs to exactly one target from initiation through attach" is
   * only true if a session cannot change which path it is travelling on.
   *
   * THE MESSAGE NAMES NOBODY. Not the other employee, not their branch, not
   * their name, not whether the session exists in some other state - a caller
   * probing with a stolen token learns only that this pairing is refused.
   */
  static assertTargetMatches(sessionTarget, callerTarget) {
    const bound = sessionTarget === null || sessionTarget === undefined ? null : Number(sessionTarget);
    const asked = callerTarget === null || callerTarget === undefined ? null : Number(callerTarget);
    if (bound === asked) return;
    throw new ConflictError("that verification session cannot be used for this employee");
  }

  /** Drops anything that looks like it carries the number itself. */
  static stripAadhaarKeys(demographics) {
    const out = { ...(demographics || {}) };
    for (const k of Object.keys(out)) {
      if (/aadhaar|uid|vid/i.test(k)) delete out[k];
    }
    return out;
  }

  /**
   * The create / rejoin / already_employed answer. Only ever produced after a
   * verification the provider confirmed - there is no path to this from an
   * unverified session.
   */
  static decision({ verificationId, last4, demographics, existing }) {
    const suggested = EmployeeAadhaarUsecase.mapDemographics(demographics);
    const base = {
      code: 200,
      verification_id: verificationId,
      aadhaar_last4: last4,
      status: "verified",
      verified_demographics: demographics,
      suggested_employee_fields: suggested,
    };
    if (!existing) {
      return {
        ...base,
        duplicate: false,
        next_action: "create",
        message: "No existing employee holds this Aadhaar. Confirm the details and create the employee.",
      };
    }
    const active = Number(existing.employee_status) === 1;
    return {
      ...base,
      duplicate: true,
      employee_id: existing.employee_id,
      existing_employee: {
        employee_id: existing.employee_id,
        is_active: active,
        latest_period_no: existing.period_no,
        latest_period_state: existing.period_state,
        last_ended_on: existing.last_ended_on,
      },
      next_action: active ? "already_employed" : "rejoin",
      message: active
        ? `This Aadhaar already belongs to employee ${existing.employee_id}, who is currently employed. Do not create a second record.`
        : `This Aadhaar already belongs to employee ${existing.employee_id}, who has left. Use Rejoin on that employee_id rather than creating a new one.`,
    };
  }

  _log(level, code, description, ref = {}) {
    logger.Log({
      level,
      component: "USECASE.EMPLOYEE_AADHAAR",
      // Nothing passed to `description` or `ref` by this class ever contains
      // a number; only the last four digits and the verification id.
      code: `USECASE.EMPLOYEE_AADHAAR.${code}`,
      description,
      category: "",
      ref,
    });
  }

  assertEnabled() {
    if (!config.enabled) throw new ValidationError(config.DISABLED_MESSAGE, 503);
  }

  /**
   * Maps a verified payload onto employee columns through the allowlist.
   * Anything the provider sends that is not in `DEMOGRAPHIC_MAP` is dropped
   * silently - it is not ours to store.
   */
  static mapDemographics(demographics) {
    const out = {};
    if (!demographics || typeof demographics !== "object") return out;
    for (const [from, to] of Object.entries(DEMOGRAPHIC_MAP)) {
      const value = demographics[from];
      if (value === undefined || value === null || String(value).trim() === "") continue;
      if (to === "dob") {
        if (out.dob) continue; // date_of_birth wins; dob is the fallback spelling
        const d = isoDate(value);
        if (d) out.dob = d;
        continue;
      }
      if (to === "gender") {
        const g = GENDER[String(value).trim().toUpperCase()];
        if (g) out.gender = g;
        continue;
      }
      out[to] = String(value).trim();
    }
    return out;
  }

  /**
   * The MANUAL path: an authorised HR user attests to an Aadhaar they checked
   * themselves. OFF unless AADHAAR_ALLOW_MANUAL is set, never a fallback for
   * a Sandbox outage, and stored with `provider = 'manual'` so it can never
   * be mistaken for a Sandbox-verified record.
   */
  async verify(input, { actorEmployeeId = null, ip = null } = {}) {
    this.assertEnabled();
    if (!kycConfig.allowManualAadhaar) {
      throw new ValidationError(
        "Manual Aadhaar attestation is disabled on this server. Use the DigiLocker flow: " +
          "POST /hr/aadhaar/initiate then POST /hr/aadhaar/complete.",
        409
      );
    }

    if (input.consent_given !== true) {
      throw new ValidationError(
        "consent_given must be true: an Aadhaar may not be recorded without the holder's consent"
      );
    }

    // Throws a ValidationError naming the problem and never the number.
    const derived = crypto.derive(input.aadhaar_number);

    // Demographics are what the provider asserted. The number is not part of
    // that payload and is stripped if a caller tries to include it.
    const demographics = { ...(input.demographics || {}) };
    for (const k of Object.keys(demographics)) {
      if (/aadhaar|uid/i.test(k)) delete demographics[k];
    }

    const existing = await this.repo.findByFingerprint(derived.fingerprint);

    const expiresAt = new Date(Date.now() + config.verificationTtlMinutes * 60 * 1000);
    const verificationId = await this.repo.createVerification({
      aadhaar_fingerprint: derived.fingerprint,
      aadhaar_last4: derived.last4,
      aadhaar_ciphertext: existing ? null : derived.ciphertext,
      aadhaar_iv: existing ? null : derived.iv,
      aadhaar_auth_tag: existing ? null : derived.auth_tag,
      key_version: derived.key_version,
      status: "verified",
      provider: "manual",
      provider_reference: input.provider_reference || null,
      verified_at: new Date(),
      consent_given: 1,
      consent_version: config.consentVersion,
      consent_actor_employee_id: actorEmployeeId,
      consent_ip: ip,
      consent_at: new Date(),
      demographics_json: JSON.stringify(demographics),
      expires_at: expiresAt,
    });

    this._log(
      logger.LEVEL.INFO,
      "VERIFIED",
      `verification ${verificationId} recorded for Aadhaar ending ${derived.last4}` +
        (existing ? `; already held by employee ${existing.employee_id}` : ""),
      { verificationId, last4: derived.last4, actorEmployeeId }
    );

    const suggested = EmployeeAadhaarUsecase.mapDemographics(demographics);

    if (existing) {
      // The whole point: HR is told who this is and what to do next, rather
      // than being allowed to create a second record for the same person.
      const active = Number(existing.employee_status) === 1;
      return {
        code: 200,
        verification_id: verificationId,
        aadhaar_last4: derived.last4,
        duplicate: true,
        existing_employee: {
          employee_id: existing.employee_id,
          is_active: active,
          latest_period_no: existing.period_no,
          latest_period_state: existing.period_state,
          last_ended_on: existing.last_ended_on,
        },
        next_action: active ? "already_employed" : "rejoin",
        message: active
          ? `This Aadhaar already belongs to employee ${existing.employee_id}, who is currently employed. Do not create a second record.`
          : `This Aadhaar already belongs to employee ${existing.employee_id}, who has left. Use Rejoin on that employee_id rather than creating a new one.`,
        suggested_employee_fields: suggested,
      };
    }

    return {
      code: 200,
      verification_id: verificationId,
      aadhaar_last4: derived.last4,
      duplicate: false,
      next_action: "create",
      message: "No existing employee holds this Aadhaar. Confirm the details and create the employee.",
      suggested_employee_fields: suggested,
      expires_at: expiresAt.toISOString(),
    };
  }

  /**
   * HR'S MANUAL APPROVAL - when the QR cannot be read, HR checks the original
   * Aadhaar by hand and approves it.
   *
   * Produces a `verified` session exactly like the QR path - same
   * fingerprint, ciphertext and duplicate check - with `provider:
   * manual_hr`, so it is consumed by the same attach and is never mistaken
   * for a QR verification. The route requires `approve_aadhaar_manually`,
   * the branch scope and a PENDING Aadhaar; this requires the Aadhaar copy
   * on file to show the same last four as the number entered, and HR's
   * explicit statement that the original was checked.
   */
  async approveManually(input, { actorEmployeeId = null, ip = null, targetEmployeeId, copy = null } = {}) {
    this.assertEnabled();
    if (input.consent_given !== true) {
      throw new ValidationError("consent_given must be true: an Aadhaar may not be recorded without the holder's consent");
    }
    if (input.original_checked !== true) {
      throw new ValidationError("Confirm that the original Aadhaar was checked against this employee before approving it.");
    }
    const derived = crypto.derive(input.aadhaar_number);
    if (!copy) {
      throw new ValidationError("Upload the Aadhaar copy first. Manual approval is checked against the copy on file.");
    }
    if (copy.aadhaar_last4 && String(copy.aadhaar_last4) !== String(derived.last4)) {
      throw new ValidationError(
        `The Aadhaar copy on file ends ${copy.aadhaar_last4}, but the number entered ends ${derived.last4}. Check the number.`
      );
    }

    const allowed = ["name", "date_of_birth", "gender", "address"];
    const demographics = {};
    for (const k of allowed) {
      const v = input.demographics && input.demographics[k];
      if (v !== undefined && v !== null && String(v).trim() !== "") demographics[k] = String(v).trim().slice(0, 500);
    }

    const now = new Date();
    const existing = await this.repo.findByFingerprint(derived.fingerprint);
    const verificationId = await this.repo.createVerification({
      aadhaar_fingerprint: derived.fingerprint,
      aadhaar_last4: derived.last4,
      aadhaar_ciphertext: existing ? null : derived.ciphertext,
      aadhaar_iv: existing ? null : derived.iv,
      aadhaar_auth_tag: existing ? null : derived.auth_tag,
      key_version: derived.key_version,
      status: "verified",
      provider: "manual_hr",
      provider_reference: `approved by employee ${actorEmployeeId}; copy ${copy.employee_aadhaar_copy_id || ""}`.slice(0, 128),
      verified_at: now,
      consent_given: 1,
      consent_version: config.consentVersion,
      consent_actor_employee_id: actorEmployeeId,
      consent_ip: ip,
      consent_at: now,
      initiated_by_employee_id: actorEmployeeId,
      target_employee_id: Number(targetEmployeeId),
      initiated_at: now,
      demographics_json: JSON.stringify(demographics),
      expires_at: new Date(Date.now() + config.verificationTtlMinutes * 60 * 1000),
    });
    this._log(
      logger.LEVEL.INFO,
      "MANUAL-APPROVED",
      `verification ${verificationId}: employee ${actorEmployeeId} manually approved Aadhaar ending ${derived.last4} for employee ${targetEmployeeId}` +
        (existing ? `; already held by employee ${existing.employee_id}` : ""),
      { verificationId, last4: derived.last4, actorEmployeeId, targetEmployeeId }
    );
    if (existing) {
      throw new ConflictError(
        `This Aadhaar already belongs to employee ${existing.employee_id}. It cannot be approved for another employee.`,
        { existing_employee_id: existing.employee_id }
      );
    }
    return { verification_id: verificationId, aadhaar_last4: derived.last4 };
  }

  /**
   * Consumes a verification inside the CALLER's transaction and writes the
   * identity row. Called only by Create Employee, so the identity and the
   * employee it belongs to commit together or not at all.
   *
   * Returns the demographic fields the payload permits, for the caller to
   * apply to the employee row.
   */
  async attachToEmployee(tx, verificationId, employeeId, { actorEmployeeId = null } = {}) {
    this.assertEnabled();

    const v = await this.repo.lockVerificationForUse(tx, verificationId);
    if (!v) throw new ValidationError(`verification ${verificationId} does not exist`);

    // THE FINAL AND MOST IMPORTANT ENFORCEMENT OF THE TARGET BINDING.
    //
    // Here rather than only on the route, because this is the one funnel every
    // consume goes through - Create Employee and the existing-employee attach
    // alike - and a check that lives on a route is a check that a new route
    // can forget. Under the same lock as the row it is about.
    //
    // ASYMMETRIC ON PURPOSE, and this is the one place it is: a session with
    // NO target is still attachable to any employee the CALLER was authorized
    // for, because that is exactly what "Skip for now, attach later" and every
    // historical row are - unbound onboarding sessions, consumed by an attach
    // that carries its own `employee_edit` + branch-scope authorization. A
    // session WITH a target may only ever be consumed by that employee.
    if (v.target_employee_id !== null && v.target_employee_id !== undefined) {
      if (Number(v.target_employee_id) !== Number(employeeId)) {
        throw new ConflictError("that verification session cannot be used for this employee");
      }
    }

    if (v.status !== "verified") {
      throw new ConflictError(`verification ${verificationId} has already been ${v.status}`);
    }
    if (new Date(v.expires_at).getTime() < Date.now()) {
      throw new ValidationError(`verification ${verificationId} has expired; verify the Aadhaar again`);
    }
    if (Number(v.consent_given) !== 1) {
      throw new ValidationError(`verification ${verificationId} has no recorded consent`);
    }

    // FIRST, because it is the answer worth giving. Checked here, inside the
    // transaction and under the unique index, so two creates racing on the
    // same Aadhaar cannot both succeed - and so a caller learns WHICH
    // employee_id already holds it rather than being told something true but
    // useless about the row's ciphertext having been cleared.
    const clash = await this.repo.findByFingerprint(v.aadhaar_fingerprint, tx);
    if (clash) {
      throw new ConflictError(
        `this Aadhaar already belongs to employee ${clash.employee_id}; use Rejoin on that employee_id`,
        { existing_employee_id: clash.employee_id }
      );
    }
    if (!v.aadhaar_ciphertext) {
      throw new ConflictError(
        `verification ${verificationId} carries no Aadhaar to store; it was raised against an employee who already exists`
      );
    }

    // THE VERIFIED LEGAL NAME, PRESERVED SEPARATELY.
    //
    // It was previously only ever mapped onto `new_employee.employee_name`
    // and then lost: editing the employee's name - which HR legitimately
    // does, for a preferred or an operational spelling - overwrote the only
    // record of what the Aadhaar actually said. The two are different
    // questions, so they are now two fields:
    //
    //   name_as_per_aadhaar   verified legal identity, written once here
    //   employee_name         operational / display name, freely editable
    //
    // Trimmed and bounded to the column, and left NULL rather than blank
    // when the payload carried no name: NULL means "the verification did not
    // return one", and an empty string would claim it returned nothing.
    const verifiedName = EmployeeAadhaarUsecase.verifiedNameOf(v.demographics_json);

    await this.repo.createIdentity(tx, {
      employee_id: employeeId,
      name_as_per_aadhaar: verifiedName,
      aadhaar_fingerprint: v.aadhaar_fingerprint,
      aadhaar_last4: v.aadhaar_last4,
      aadhaar_ciphertext: v.aadhaar_ciphertext,
      aadhaar_iv: v.aadhaar_iv,
      aadhaar_auth_tag: v.aadhaar_auth_tag,
      key_version: v.key_version,
      verification_id: v.verification_id,
      verified_at: v.verified_at,
      created_by: actorEmployeeId,
      updated_by: actorEmployeeId,
    });

    const consumed = await this.repo.consumeVerification(tx, verificationId, employeeId);
    if (consumed === 0) throw new ConflictError(`verification ${verificationId} was consumed concurrently`);

    let demographics = v.demographics_json;
    if (typeof demographics === "string") {
      try {
        demographics = JSON.parse(demographics);
      } catch (err) {
        demographics = null;
      }
    }

    this._log(logger.LEVEL.INFO, "ATTACHED", `Aadhaar ending ${v.aadhaar_last4} attached to employee ${employeeId}`, {
      employeeId,
      verificationId,
      actorEmployeeId,
    });

    return {
      aadhaar_last4: v.aadhaar_last4,
      verified_at: v.verified_at,
      name_as_per_aadhaar: verifiedName,
      demographic_fields: EmployeeAadhaarUsecase.mapDemographics(demographics),
      // Verified by UIDAI's signed QR: these REPLACE what was typed (see
      // utils/aadhaar_qr_authoritative.js). Empty for every other path.
      authoritative_fields: v.provider === "uidai_secure_qr" ? qrAuthoritativeFields(demographics) : {},
    };
  }

  /**
   * The verified name a demographics payload carries, or null.
   *
   * Static and pure, so the rule is one line in one place and testable
   * without a database: the JSON may arrive already parsed (the driver's
   * JSON column) or as text (a locked row read back), and neither form may
   * throw.
   */
  static verifiedNameOf(demographicsJson) {
    let demographics = demographicsJson;
    if (typeof demographics === "string") {
      try {
        demographics = JSON.parse(demographics);
      } catch (err) {
        return null;
      }
    }
    if (!demographics || typeof demographics !== "object") return null;
    const name = demographics.name;
    if (name === null || name === undefined) return null;
    const trimmed = String(name).trim();
    return trimmed === "" ? null : trimmed.slice(0, 191);
  }

  /**
   * The mappable demographics of a verification, WITHOUT consuming it.
   *
   * Create Employee needs these BEFORE it inserts the row, not after:
   * `new_employee.employee_name` is NOT NULL, so an HR user who verified an
   * Aadhaar and let the name come from it would otherwise be inserting a NULL
   * name and only filling it in a moment later. Reading them up front is what
   * makes "verify, then create without retyping the name" actually work.
   *
   * This validates nothing and changes nothing; `attachToEmployee` remains the
   * only thing that may consume a verification, and it re-reads the same row
   * under a lock.
   */
  async previewDemographics(verificationId) {
    const v = await this.repo.getVerificationDemographics(verificationId);
    if (!v) return {};
    let demographics = v.demographics_json;
    if (typeof demographics === "string") {
      try {
        demographics = JSON.parse(demographics);
      } catch (err) {
        demographics = null;
      }
    }
    return EmployeeAadhaarUsecase.mapDemographics(demographics);
  }

  /** The display record. Last four and provenance; never the number. */
  async getIdentity(employeeId) {
    return this.repo.getIdentity(employeeId);
  }

  async getVerification(verificationId) {
    return this.repo.getVerification(verificationId);
  }

  /**
   * The full number, for PF and ESI filing. Behind `view_aadhaar_full` at the
   * route, logged every time, and the only caller of the decrypt path.
   */
  async revealFullNumber(employeeId, { actorEmployeeId = null } = {}) {
    this.assertEnabled();
    const row = await this.repo.getIdentityForDecrypt(employeeId);
    if (!row) throw new ValidationError(`employee ${employeeId} has no Aadhaar on record`, 404);
    const number = crypto.decrypt({
      ciphertext: row.aadhaar_ciphertext,
      iv: row.aadhaar_iv,
      auth_tag: row.aadhaar_auth_tag,
    });
    // The access itself is the thing worth recording; the value never is.
    this._log(
      logger.LEVEL.INFO,
      "FULL-NUMBER-READ",
      `employee ${actorEmployeeId} read the full Aadhaar of employee ${employeeId} (ending ${row.aadhaar_last4})`,
      { employeeId, actorEmployeeId }
    );
    return { employee_id: employeeId, aadhaar_number: number, aadhaar_last4: row.aadhaar_last4 };
  }
}

module.exports = (aadhaarRepo, sandboxAadhaar, qr) =>
  new EmployeeAadhaarUsecase(aadhaarRepo, sandboxAadhaar, qr);
module.exports.EmployeeAadhaarUsecase = EmployeeAadhaarUsecase;
module.exports.DEMOGRAPHIC_MAP = DEMOGRAPHIC_MAP;
module.exports.ValidationError = ValidationError;
module.exports.ConflictError = ConflictError;
