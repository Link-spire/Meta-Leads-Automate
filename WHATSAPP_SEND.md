# WhatsApp custom send

`POST /whatsapp/send` sends one custom WhatsApp text to each phone number.

Both clinics use the same WhatsApp number. This endpoint needs only the phone numbers and the message.

## URL

```
https://meta-leads-automate-plum.vercel.app/whatsapp/send
```

## Headers

```
Authorization: Bearer <WHATSAPP_API_KEY>
Content-Type: application/json
```

`WHATSAPP_API_KEY` must be set in Vercel. The same value can also be sent as `Authorization: <WHATSAPP_API_KEY>`.

## Body

```json
{
  "numbers": ["+923425552020", "+16478703117"],
  "message": "Your custom message"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `numbers` | string array | Yes | 1 to 100 phone numbers. `phones` is also accepted. |
| `message` | string | Yes | Custom text, 1 to 4096 characters. |

Canadian numbers may omit `+1`. Other countries should include the country code.

## Success response

```json
{
  "sent": 2,
  "failed": 0,
  "skipped": 0,
  "results": [
    { "phone": "***2020", "ok": true, "detail": "wamid.example" },
    { "phone": "***3117", "ok": true, "detail": "wamid.example" }
  ]
}
```

Phone numbers in the response are masked.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | `numbers` is missing, empty, over 100, or `message` is empty or too long. |
| `401` | `Authorization` is missing or does not match `WHATSAPP_API_KEY`. |
| `502` | WhatsApp rejected every number, or the shared WhatsApp token or phone number id is missing. |
| `503` | `WHATSAPP_API_KEY` is not set on the server. |

## Example

```bash
curl -X POST "https://meta-leads-automate-plum.vercel.app/whatsapp/send" \
  -H "Authorization: Bearer <WHATSAPP_API_KEY>" \
  -H "Content-Type: application/json" \
  -d "{\"numbers\":[\"+923425552020\"],\"message\":\"Your custom message\"}"
```

## Delivery note

WhatsApp delivers a custom text only if that person messaged the clinic WhatsApp number in the last 24 hours. A first message to a new lead must use an approved template.
