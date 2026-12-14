export const dynamic = "force-dynamic";
import React from "react";
import ReviewVideoEditor from "../ReviewVideoEditor";

const page = ({ params }: { params: { id: string } }) => {
  return <ReviewVideoEditor videoId={params.id} />;
};

export default page;
