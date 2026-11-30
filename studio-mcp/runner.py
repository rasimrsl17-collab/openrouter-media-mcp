"""Run one OpenMontage tool in a fresh process: python runner.py <tool> <inputs.json> <result.json>.

cwd is the user's workspace; PYTHONPATH points at the OpenMontage checkout.
"""

import json
import sys
import traceback


def main() -> None:
    name, inputs_file, result_file = sys.argv[1:4]
    out = {"success": False, "error": "did not run"}
    try:
        from tools.tool_registry import registry

        registry.discover()
        tool = registry.get(name)
        if tool is None:
            out = {"success": False, "error": f"no OpenMontage tool named {name}"}
        else:
            inputs = json.load(open(inputs_file, encoding="utf-8"))
            status = tool.get_status()
            if getattr(status, "value", str(status)) != "available":
                out = {
                    "success": False,
                    "error": f"{name} is not available on this server ({getattr(status, 'value', status)}). "
                    f"Needs: {', '.join(tool.dependencies) or '-'}",
                }
            else:
                r = tool.execute(inputs)
                out = {
                    "success": bool(r.success),
                    "data": r.data,
                    "artifacts": [str(a) for a in (r.artifacts or [])],
                    "error": r.error,
                    "cost_usd": r.cost_usd,
                    "duration_seconds": r.duration_seconds,
                    "model": r.model,
                }
    except Exception as err:  # noqa: BLE001
        out = {"success": False, "error": f"{type(err).__name__}: {err}", "trace": traceback.format_exc()[-2000:]}
    with open(result_file, "w", encoding="utf-8") as f:
        json.dump(out, f, default=str, ensure_ascii=False)


if __name__ == "__main__":
    main()
