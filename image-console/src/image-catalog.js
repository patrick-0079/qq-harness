import { openaiModels } from "./openai-models.js";
const imageModelSource =
  "https://resonate.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d";
const dynamic =
  "\u6309\u6A21\u578B\u3001\u5C3A\u5BF8\u53CA\u53C2\u6570\u52A8\u6001\u8BA1\u8D39\uFF1B\u5B98\u65B9\u672A\u516C\u5E03\u56FA\u5B9A\u5355\u4EF7";
const imageModels = [
  {
    id: "star3",
    name: "\u661F\u6D41 Star-3 Alpha",
    text: true,
    image: true,
    price: dynamic,
  },
  {
    id: "kontext-pro",
    name: "F.1 Kontext Pro",
    text: true,
    image: true,
    points: 29,
    price:
      "29 \u79EF\u5206/\u5F20\uFF08\u5B98\u65B9\u539F\u4EF7 \xA50.29/\u5F20\uFF09",
  },
  {
    id: "kontext-max",
    name: "F.1 Kontext Max",
    text: true,
    image: true,
    points: 58,
    price:
      "58 \u79EF\u5206/\u5F20\uFF08\u5B98\u65B9\u539F\u4EF7 \xA50.58/\u5F20\uFF09",
  },
  ...["turbo", "normal", "masterpiece"].map((tier) => ({
    id: `img1-${tier}`,
    name: `IMG1 \xB7 ${tier}`,
    text: true,
    image: true,
    price: dynamic,
  })),
  {
    id: "libdream",
    name: "LibDream",
    text: true,
    image: false,
    price: dynamic,
  },
  { id: "libedit", name: "LibEdit", text: false, image: true, price: dynamic },
  {
    id: "libedit-v2",
    name: "LibEdit V2",
    text: false,
    image: true,
    price: dynamic,
  },
  {
    id: "seedream-4",
    name: "LibDream 4.0 / Seedream 4.0",
    text: true,
    image: true,
    price: dynamic,
  },
  {
    id: "seedream-4.5",
    name: "LibDream 4.5 / Seedream 4.5",
    text: true,
    image: true,
    price: dynamic,
  },
  {
    id: "qwen-image",
    name: "Qwen Image",
    text: true,
    image: false,
    price: dynamic,
    checkpoint: "75e0be0c93b34dd8baeec9c968013e0c",
  },
  ...openaiModels,
];
function imageModelInfo(id) {
  const model = imageModels.find((m) => m.id === id);
  if (!model) throw Error("\u672A\u77E5\u751F\u56FE\u6A21\u578B");
  return model;
}
export { imageModelInfo, imageModelSource, imageModels };
