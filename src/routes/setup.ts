import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { db, mongoClient } from '../db/mongo.js';
import { asyncRoute, HttpError } from '../utils/http.js';

// Optional, single-use initialization for a newly provisioned database.
// Disabled unless the operator configures both variables, and permanently locked
// after the first successful initialization. Normal registration never accepts roles.
export const setupRouter=Router();
setupRouter.post('/bootstrap',asyncRoute(async(req,res)=>{
 if(!env.BOOTSTRAP_TOKEN || !env.BOOTSTRAP_ADMIN_EMAIL)throw new HttpError(404,'Setup is disabled.');
 const supplied=Buffer.from(req.header('x-setup-token')??'');const expected=Buffer.from(env.BOOTSTRAP_TOKEN);
 if(supplied.length!==expected.length || !timingSafeEqual(supplied,expected))throw new HttpError(403,'Setup authorization failed.');
 await mongoClient().withSession(async session=>session.withTransaction(async()=>{
   const settings=db().collection<{_id:string;completedAt:Date}>('platformSettings');
   if(await settings.findOne({_id:'bootstrap'},{session}))throw new HttpError(409,'Setup has already completed.');
   const admin=await db().collection('users').findOne({email:env.BOOTSTRAP_ADMIN_EMAIL},{session});
   if(!admin)throw new HttpError(409,'Register the configured administrator account first.');
   await settings.insertOne({_id:'bootstrap',completedAt:new Date()},{session});
   await db().collection('users').updateOne({_id:admin._id},{$set:{role:'admin',sellerStatus:'none',updatedAt:new Date()}},{session});
 }));
 res.json({success:true,message:'Administrator initialized. Setup is now locked.'});
}));
