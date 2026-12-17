export const dynamic = "force-dynamic";
import React from "react";
import AdminPost from "../../components/Post/PostCreate/Create";
import { cookies } from "next/headers";


const page = async({ searchParams }: { searchParams?: { review?: string } }) => {
  const cookieStore = await cookies();
  const token:any = cookieStore.get("authToken");
  // ?review=1 comes from the "New review article" button on Review Videos.
  return <AdminPost token={token.value} fromReviews={searchParams?.review === "1"}/>;
};

export default page;
