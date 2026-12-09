# Announcement photos on the phone channel

An announcement with a photo included on the phone channel sends one MMS with
the existing message, optional HTTPS link and STOP footer. Without a photo on
that channel it stays SMS. Email delivery and old drafts/history retain their
previous behavior until the photo option is selected. The existing SMS consent,
opt-out, scheduling and delivery tracking apply to MMS.

Before using real MMS in production, configure the backend environment with
`BULK_MMS_PUBLIC_ORIGIN=https://api.authenticevolutionco.com` (HTTPS public API
origin, without a path). Serve `/api/bulk-mms-media/` on the existing backend
reverse proxy for GET and HEAD. The queue passes only a signed, expiring URL for
the specific image on a confirmed real announcement. Redact query strings
from access logs for this route, as the signature is a temporary credential.
The existing photo upload and preview remain administrator-only.

No database migration or additional Messaging Service is introduced. Check the
existing sender's MMS capability and converter setting. The preview shows the
photo above the text; the recipient messaging app controls its actual layout.
Verify with a non-customer iPhone and Android before a broad send. Local sends
remain simulations.
