"""System prompt for the Rochester Max tier (port of server/prompts/rochesterMaxPrompt.js)."""
from ._small_prompts import _MAX_PROMPT_TEMPLATE


def build_rochester_max_prompt(company_name: str = "Rochester Electronics", domain: str = "rocelec.com") -> str:
    return _MAX_PROMPT_TEMPLATE.replace("@@COMPANY@@", company_name).replace("@@DOMAIN@@", domain)
