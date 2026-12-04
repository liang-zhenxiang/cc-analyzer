import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CostBasisTag, SubscriptionTag } from "./CostBasisTag";

/**
 * 口径标签是纯文字（设计规格 §5.2）：没有底色、没有描边、没有圆点。
 * 来源徽章（`ProvenanceBadge`）不因本块增加——两者是正交的两根轴。
 */
describe("CostBasisTag", () => {
  it("三档口径各自渲染固定文字与 data-basis", () => {
    const { rerender } = render(<CostBasisTag basis="recorded" />);
    const recorded = screen.getByText("记录");
    expect(recorded).toHaveAttribute("data-basis", "recorded");
    // 纯文字标签：可见文字就是可访问名，不额外藏 title / aria-label。
    expect(recorded).not.toHaveAttribute("aria-label");
    expect(recorded).not.toHaveAttribute("title");

    rerender(<CostBasisTag basis="calculated" />);
    expect(screen.getByText("计算")).toHaveAttribute("data-basis", "calculated");

    rerender(<CostBasisTag basis="unpriced" />);
    expect(screen.getByText("无法定价")).toHaveAttribute("data-basis", "unpriced");
  });
});

describe("SubscriptionTag", () => {
  it("未声明时什么都不渲染——关闭不等于按量付费，也不能凭空标 $0", () => {
    const { container } = render(<SubscriptionTag state="undeclared" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("无法判断时同样不渲染——读到坏数据不能假装已声明", () => {
    const { container } = render(<SubscriptionTag state="unknown" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("已声明时只加一枚文字标签，文案与探针固定", () => {
    render(<SubscriptionTag state="subscribed" />);

    const tag = screen.getByText("订阅内 · 边际成本 $0");
    expect(tag).toHaveAttribute("data-probe", "cost-subscription-tag");
    expect(tag).toHaveAttribute("data-state", "subscribed");
    expect(tag).toHaveAttribute("aria-label", "订阅内，边际成本 0 美元");
  });
});
