
import json
import re

import frappe
import requests
from frappe import _


GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"


def _gemini_model():
    return frappe.conf.get("gemini_model") or "gemini-3.8-flash"


def _gemini_request(prompt, use_google_search=True, timeout=90):
    """Send a request to Gemini with optional Google Search grounding."""

    api_key = frappe.conf.get("gemini_api_key")

    if not api_key:
        frappe.throw(
            _("Gemini API key is missing. Configure gemini_api_key in site_config.json.")
        )

    model = _gemini_model()
    url = f"{GEMINI_API_BASE}/{model}:generateContent"

    payload = {
        "contents": [
            {
                "parts": [
                    {"text": prompt}
                ]
            }
        ],
        "generationConfig": {
            "maxOutputTokens": 2048
        }
    }

    if use_google_search:
        payload["tools"] = [
            {"google_search": {}}
        ]

    try:
        response = requests.post(
            url,
            headers={
                "x-goog-api-key": api_key,
                "Content-Type": "application/json"
            },
            json=payload,
            timeout=timeout
        )

        if not response.ok:
            frappe.log_error(
                title="Gemini API Error",
                message=(
                    f"HTTP Status: {response.status_code}\n"
                    f"Model: {model}\n"
                    f"Response: {response.text[:4000]}"
                )
            )

            if response.status_code == 400:
                frappe.throw(
                    _("Gemini rejected the request. Check the model and request configuration.")
                )

            if response.status_code == 401 or response.status_code == 403:
                frappe.throw(
                    _("Gemini authentication failed. Check the API key and project permissions.")
                )

            if response.status_code == 429:
                frappe.throw(
                    _("Gemini quota or rate limit exceeded. Check billing and API usage.")
                )

            frappe.throw(
                _("Gemini API returned HTTP {0}. Check Error Log.").format(
                    response.status_code
                )
            )

        data = response.json()

    except requests.Timeout:
        frappe.log_error(
            title="Gemini API Timeout",
            message=frappe.get_traceback()
        )
        frappe.throw(_("Gemini request timed out. Please try again."))

    except requests.RequestException:
        frappe.log_error(
            title="Gemini Connection Error",
            message=frappe.get_traceback()
        )
        frappe.throw(_("Could not connect to Gemini API."))

    except ValueError:
        frappe.log_error(
            title="Gemini Invalid JSON",
            message=frappe.get_traceback()
        )
        frappe.throw(_("Gemini returned an invalid response."))

    candidates = data.get("candidates") or []

    if not candidates:
        reason = (
            data.get("promptFeedback", {}).get("blockReason")
            or "No response candidate returned"
        )
        frappe.throw(
            _("Gemini could not generate a response: {0}").format(reason)
        )

    candidate = candidates[0]

    parts = candidate.get("content", {}).get("parts", [])

    response_text = "\n".join(
        part.get("text", "")
        for part in parts
        if part.get("text")
    ).strip()

    if not response_text:
        reason = candidate.get("finishReason", "unknown")
        frappe.throw(
            _("Gemini returned an empty response. Finish reason: {0}").format(reason)
        )

    # Extract Google Search grounding sources.
    grounding = candidate.get("groundingMetadata") or {}

    sources = []
    seen_urls = set()

    for chunk in grounding.get("groundingChunks", []):
        web = chunk.get("web") or {}

        url = (web.get("uri") or "").strip()
        title = (web.get("title") or "").strip()

        if url and url not in seen_urls:
            seen_urls.add(url)

            sources.append({
                "title": title or url,
                "url": url
            })

    search_queries = grounding.get("webSearchQueries") or []

    return {
        "text": response_text,
        "sources": sources,
        "search_performed": bool(search_queries or sources),
        "search_queries": search_queries
    }


def _parse_json_response(text):
    """Parse JSON even if Gemini returns Markdown code fences."""

    cleaned = (text or "").strip()

    cleaned = re.sub(
        r"^```(?:json)?\s*",
        "",
        cleaned,
        flags=re.IGNORECASE
    )

    cleaned = re.sub(r"\s*```$", "", cleaned)

    try:
        return json.loads(cleaned)

    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")

        if start >= 0 and end > start:
            return json.loads(cleaned[start:end + 1])

        raise


def _existing_names(doctype, limit=1000):
    """Get existing ERPNext Link records."""

    if not frappe.db.exists("DocType", doctype):
        return []

    return frappe.get_all(
        doctype,
        pluck="name",
        order_by="name asc",
        limit_page_length=limit
    )


def _resolve_link(doctype, value):
    """Return an exact existing ERPNext record. Never use fuzzy matching."""

    value = str(value or "").strip()

    if not value:
        return ""

    if not frappe.db.exists("DocType", doctype):
        return ""

    if frappe.db.exists(doctype, value):
        return value

    # Case-insensitive exact match.
    rows = frappe.get_all(
        doctype,
        fields=["name"],
        filters=[["name", "like", value]],
        limit_page_length=100
    )

    for row in rows:
        if row.name.casefold() == value.casefold():
            return row.name

    return ""


def _validate_fields(fields, company=None):
    """Validate AI-generated values before returning them to ERPNext."""

    fields = fields if isinstance(fields, dict) else {}

    cleaned = {
        "item_name": str(fields.get("item_name") or "").strip(),
        "hsn_code": "",
        "description": str(fields.get("description") or "").strip(),
        "item_group": "",
        "uom": "",
        "is_stock_item": fields.get("is_stock_item"),
        "is_asset_item": fields.get("is_asset_item"),
        "asset_code": "",
        "asset_category": "",
        "expense_account": ""
    }

    cleaned["hsn_code"] = _resolve_link(
        "GST HSN Code",
        fields.get("hsn_code")
    )

    cleaned["item_group"] = _resolve_link(
        "Item Group",
        fields.get("item_group")
    )

    cleaned["uom"] = _resolve_link(
        "UOM",
        fields.get("uom")
    )

    cleaned["asset_category"] = _resolve_link(
        "Asset Category",
        fields.get("asset_category")
    )

    account = str(fields.get("expense_account") or "").strip()

    if account and frappe.db.exists("DocType", "Account"):

        filters = {
            "name": account,
            "is_group": 0
        }

        if company:
            filters["company"] = company

        if frappe.db.exists("Account", filters):
            cleaned["expense_account"] = account

    for key in ("is_stock_item", "is_asset_item"):
        if cleaned[key] not in (True, False, None):
            cleaned[key] = None

    if cleaned["is_asset_item"] is not True:
        cleaned["asset_category"] = ""

    return cleaned


@frappe.whitelist()
def generate_item_description(spoken_text, item_name=None):
    """Generate a technical item description using Google Search."""

    spoken_text = (spoken_text or "").strip()
    item_name = (item_name or "").strip()

    if not spoken_text and not item_name:
        frappe.throw(_("Please enter or speak an item name."))

    if len(spoken_text) > 3000 or len(item_name) > 3000:
        frappe.throw(_("Item details must be 3000 characters or fewer."))

    prompt = f"""
You are a technical product research assistant for an ERPNext system.

Research the exact product using Google Search.

Prefer:
1. Manufacturer websites.
2. Official product catalogues.
3. Technical datasheets.
4. Reliable technical sources.

Generate one professional English item description.

Include only specifications supported by research or explicitly
provided by the user.

Never invent:
- Dimensions
- Material
- Brand
- Concentration
- Certifications
- Detection range
- Output
- Technical standards

If the exact product cannot be identified, provide a safe generic
description without unverified specifications.

Item Name: {item_name or spoken_text}

Additional Details: {spoken_text or "None"}

Return only the description without a heading.
"""

    result = _gemini_request(
        prompt,
        use_google_search=True
    )

    return result["text"].strip()


@frappe.whitelist()
def generate_item_fields(spoken_text, company=None):
    """
    Generate Item Code Request fields using Gemini AI.

    HSN Code, Item Group and UOM are validated against existing ERPNext records.
    Product description is researched through Google Search grounding.
    """

    spoken_text = (spoken_text or "").strip()
    company = (company or "").strip()

    if not spoken_text:
        frappe.throw(
            _("Please speak the item name, HSN code and Item Group.")
        )

    if len(spoken_text) > 3000:
        frappe.throw(
            _("Spoken item details must be 3000 characters or fewer.")
        )

    # Fetch actual ERPNext records.
    item_groups = _existing_names(
        "Item Group",
        limit=1000
    )

    uoms = _existing_names(
        "UOM",
        limit=500
    )

    prompt = f"""
You are an AI assistant for an ERPNext Item Code Request.

The user speaks in Hindi, English or Hinglish.

Your job is to identify:
1. Item Name.
2. HSN Code explicitly spoken by the user.
3. Item Group.
4. UOM.
5. Technical product description.

Use Google Search to research the product description.

IMPORTANT RULES:

HSN CODE:
- Never invent an HSN code.
- Extract it only when explicitly spoken by the user.
- If the user does not speak an HSN code, return an empty string.
- Never use web research to guess an HSN code.

ITEM GROUP:
- Select only an exact existing name from the allowed list.
- Prefer the group explicitly spoken by the user.
- If no exact or clearly identifiable match exists, return empty.
- Never create a new Item Group.

UOM:
- Prefer the UOM spoken by the user.
- If it is not spoken, choose only when the unit is unambiguous.
- Otherwise return empty.
- Never create a new UOM.

ITEM NAME:
- Extract only the actual product name.
- Do not include HSN instructions or Item Group in the name.

DESCRIPTION:
- Research the exact product using Google Search.
- Prefer official manufacturer websites, product catalogues and technical datasheets.
- Generate a short, clear and professional English description of 20-35 words.
- Clearly explain what the item actually is and what it is used for.
- Focus on the item's actual purpose, function and practical application.
- Write in simple English so that any ERPNext user can easily understand it.
- Do not simply repeat the item name.
- Do not generate lengthy explanations, marketing language or unnecessary details.
- Never invent specifications, materials, dimensions, capacity, model numbers or technical features.
- Include technical details only when verified from reliable sources.
- If exact product information is unavailable, provide a safe and meaningful description based only on the available information.
- Return the description as one short paragraph.
- Identify the exact product, including its manufacturer, model or part number whenever available.
- Do not rely only on the spoken item name.
- Use Google Search to understand the actual product and its application.
- Prefer manufacturer documentation over general websites.
- Explain the actual function and application of the product.
- Do not assume compatibility with AAS, ICP-OES or ICP-MS unless verified.
- Do not describe a product as chemical-resistant unless supported by reliable product information.

ASSET AND STOCK:
- Return null for is_stock_item and is_asset_item.
- Return empty asset_category and expense_account.
- Never generate internal item codes or asset codes.

Return ONLY valid JSON with exactly these keys:

{{
    "item_name": "",
    "spoken_hsn_code": "",
    "item_group": "",
    "uom": "",
    "description": "",
    "is_stock_item": null,
    "is_asset_item": null,
    "asset_category": "",
    "expense_account": ""
}}

Company: {company or "Not provided"}

Allowed Item Groups:
{json.dumps(item_groups, ensure_ascii=False)}

Allowed UOMs:
{json.dumps(uoms, ensure_ascii=False)}

Exact User Speech:
{spoken_text}
"""

    result = _gemini_request(
        prompt,
        use_google_search=True
    )

    try:
        fields = _parse_json_response(result["text"])

    except (ValueError, TypeError):
        frappe.log_error(
            title="Gemini Item Fields Parsing Error",
            message=(
                f"Raw response:\n{result['text'][:5000]}\n\n"
                f"Traceback:\n{frappe.get_traceback()}"
            )
        )

        frappe.throw(
            _("Could not understand the AI response. Please try again.")
        )

    if not isinstance(fields, dict):
        frappe.throw(_("Invalid AI response format."))

    item_name = str(fields.get("item_name") or "").strip()
    description = str(fields.get("description") or "").strip()

    if not item_name:
        frappe.throw(
            _("AI could not identify the item name. Please speak again.")
        )

    if not description:
        frappe.throw(
            _("AI could not generate the item description. Please try again.")
        )

    # HSN must match an existing GST HSN Code record.
    spoken_hsn = str(fields.get("spoken_hsn_code") or "").strip()

    hsn_code = _resolve_link(
        "GST HSN Code",
        spoken_hsn
    )

    # Validate Item Group and UOM.
    item_group = _resolve_link(
        "Item Group",
        fields.get("item_group")
    )

    uom = _resolve_link(
        "UOM",
        fields.get("uom")
    )

    # Prepare only validated values.
    fields["item_name"] = item_name
    fields["description"] = description
    fields["hsn_code"] = hsn_code
    fields["item_group"] = item_group
    fields["uom"] = uom

    cleaned = _validate_fields(
        fields,
        company=company
    )

    # Preserve validated values.
    cleaned["hsn_code"] = hsn_code
    cleaned["item_group"] = item_group
    cleaned["uom"] = uom

    # Matching information for Client Script.
    cleaned["hsn_matched"] = bool(hsn_code)
    cleaned["item_group_matched"] = bool(item_group)
    cleaned["uom_matched"] = bool(uom)

    # Google Search information.
    cleaned["sources"] = result["sources"]
    cleaned["search_performed"] = result["search_performed"]
    cleaned["search_queries"] = result["search_queries"]

    return cleaned
